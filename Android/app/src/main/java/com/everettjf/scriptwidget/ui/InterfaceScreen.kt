package com.everettjf.scriptwidget.ui

import android.content.Context
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.navigation.NavController
import com.everettjf.scriptwidget.AppServices
import com.everettjf.scriptwidget.SystemModules
import com.everettjf.scriptwidget.InstalledPackage
import com.everettjf.scriptwidget.core.api.DeviceInfo
import com.everettjf.scriptwidget.core.api.RuntimePolicy
import com.everettjf.scriptwidget.core.runtime.ExecutionRequest
import com.everettjf.scriptwidget.core.runtime.InterfaceRPC
import com.everettjf.scriptwidget.core.runtime.IsolatedInterfaceRPC
import com.everettjf.scriptwidget.core.runtime.MemoryPackageFiles
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.everettjf.scriptwidget.core.runtime.InterfaceTurn
import com.everettjf.scriptwidget.core.runtime.NativeInterfaceExecutor
import com.everettjf.scriptwidget.core.runtime.PackageCompiler
import com.everettjf.scriptwidget.core.runtime.PreparedPackage
import com.everettjf.scriptwidget.widget.WidgetScheduler
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal fun InstalledPackage.hasInterface(): Boolean =
    !manifestUnreadable && manifest?.optJSONObject("interface")?.optString("entry") == "app.jsx"

internal fun InstalledPackage.interfaceDestination(): String =
    if (hasInterface()) "interface/${android.net.Uri.encode(installation)}"
    else "package/${android.net.Uri.encode(name)}"

private data class InterfacePackage(val item: InstalledPackage, val prepared: JSONObject) {
    fun isCurrent(): Boolean {
        val current = AppServices.library.findByInstallation(item.installation) ?: return false
        val snapshot = prepared.optJSONObject("fileSnapshot") ?: return false
        if (!current.hasInterface() || current.directory != item.directory ||
            !snapshot.has("widget.json") || !snapshot.has("app.jsx")) return false
        val files = current.files
        // Public text resources are part of the live realm, not only JSX.
        val paths = files.paths()
        if (paths.size > 4096) return false
        val visible = paths.filter { path ->
            PackageCompiler.isTextFile(path) && path.split('/').none {
                it.startsWith(".") || it.equals("__build", true) || it.equals("__compiled", true)
            }
        }.toSet()
        if (visible != snapshot.keys().asSequence().toSet()) return false
        return visible.all { path -> files.readText(path) == snapshot.getString(path) }
    }
}

private fun prepare(context: Context, installation: String): InterfacePackage {
    val item = AppServices.library.findByInstallation(installation) ?: error("Widget is no longer installed.")
    check(item.hasInterface()) { "The interface is disabled." }
    val prepared = AppServices.runtime.compiler.prepareInterface(item.files)
    val device = DeviceInfo.device(context).put("isdarkmode",
        context.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK == android.content.res.Configuration.UI_MODE_NIGHT_YES)
    prepared.put("hostInfo", JSONObject().put("device", device).put("system", DeviceInfo.system(context)))
    return InterfacePackage(item, prepared).also { check(it.isCurrent()) { "The widget installation changed." } }
}

/** Translate only the declared storage methods to the existing Widget storage
 * implementation. No generic operation names, file paths or owner IDs are
 * accepted from the script. */
private class AndroidInterfaceSession(context: Context, private val source: InterfacePackage) : AutoCloseable {
    private val stores = SystemModules.stores(context)
    private val calendar = stores.calendar
    fun readImage(path: String): ByteArray? {
        if (!source.isCurrent()) return null
        return (source.item.files as? com.everettjf.scriptwidget.core.pkg.DiskPackageFiles)?.readInterfaceImage(path)
    }
    private fun currentActionLease(): String? = executor.currentActionLease()
    private val request = ExecutionRequest(
        prepared = PreparedPackage(source.prepared.getString("code"), emptyMap(),
            source.prepared.optJSONObject("manifest"), true, null, emptyMap()),
        files = source.item.files, packageID = source.item.installation, ownerIsCurrent = source::isCurrent, interfaceActionLease = ::currentActionLease,
    )
    val closeRequested = AtomicBoolean(false)
    private var lastReload = 0L
    private val arity = mapOf("getString" to 1, "getJSON" to 1, "setString" to 2, "setJSON" to 2,
        "compareAndSetString" to 3, "compareAndSetJSON" to 3, "remove" to 1, "keys" to 0, "clear" to 0)
    private val healthMethods = setOf("health.authorizationStatus", "health.stepCountToday", "health.activeEnergyToday", "health.heartRateLatest", "health.sleepSummary", "health.activitySummary", "health.workouts", "health.dailyStatistics")
    private val api: InterfaceRPC = object : InterfaceRPC {
        override val methods = arity.keys.map { "storage.$it" }.toSet() + setOf("ui.close", "ui.reloadWidget") +
            (if (RuntimePolicy.hasPermission(request, "network")) setOf("http.request") else emptySet()) +
            (if (RuntimePolicy.hasPermission(request, "calendar")) setOf("calendar.authorizationStatus", "calendar.requestAuthorization", "calendar.calendars", "calendar.events") +
                (if (RuntimePolicy.hasPermission(request, "calendarWrite")) setOf("calendar.create", "calendar.update", "calendar.delete") else emptySet()) else emptySet()) +
            (if (RuntimePolicy.hasPermission(request, "photos")) setOf("photos.authorizationStatus", "photos.items") else emptySet()) +
            (if (RuntimePolicy.hasPermission(request, "music")) setOf("music.authorizationStatus", "music.current") else emptySet()) +
            (if (RuntimePolicy.hasPermission(request, "location")) setOf("location.authorizationStatus", "location.current", "location.isAuthorizedForWidgetUpdates") else emptySet()) +
            (if (RuntimePolicy.hasPermission(request, "notifications")) setOf("notifications.status", "notifications.pending", "notifications.schedule", "notifications.cancel") else emptySet()) +
            (if (RuntimePolicy.hasPermission(request, "health") && runCatching { stores.healthPlatform.isAvailable() }.getOrDefault(false)) healthMethods else emptySet()) +
            (if (RuntimePolicy.hasPermission(request, "contacts")) setOf("contacts.selected") else emptySet())
        override fun invoke(method: String, arguments: Any?): CompletableFuture<String> {
            if (method == "http.request") return fetch(arguments)
            if (method.startsWith("calendar.")) return calendarCall(method, arguments)
            if (method.startsWith("notifications.")) return notificationCall(method, arguments)
            if (method in healthMethods || method == "contacts.selected" || method in setOf("photos.authorizationStatus", "photos.items", "music.authorizationStatus", "music.current", "location.authorizationStatus", "location.current", "location.isAuthorizedForWidgetUpdates")) return dataRead(method, arguments)
            val result = try {
                check(source.isCurrent()) { "[interface:identity_changed]" }
                val value = when (method) {
                    "ui.close" -> {
                        check(arguments == null || arguments == JSONObject.NULL) { "[interface:invalid_arguments]" }
                        closeRequested.set(true); true
                    }
                    "ui.reloadWidget" -> {
                        check(arguments == null || arguments == JSONObject.NULL) { "[interface:invalid_arguments]" }
                        val now = android.os.SystemClock.elapsedRealtime()
                        if (lastReload != 0L && now - lastReload < 15000) false else {
                            lastReload = now
                            WidgetScheduler.refreshPackage(context, source.item.installation)
                            true
                        }
                    }
                    else -> storage(method.removePrefix("storage."), arguments)
                }
                JSONObject().put("ok", true).put("value", value).toString()
            } catch (error: Exception) {
                JSONObject().put("ok", false).put("error", (error.message ?: "[interface:bridge_denied]").take(512)).toString()
            }
            return CompletableFuture.completedFuture(result)
        }
    }
    val executor: NativeInterfaceExecutor = NativeInterfaceExecutor(AppServices.runtime.scripts, source::isCurrent, api)

    private fun dataRead(method: String, arguments: Any?): CompletableFuture<String> {
        val result = CompletableFuture<String>()
        fun fail(message: String) { result.complete(JSONObject().put("ok", false).put("error", message.take(512)).toString()) }
        result.whenComplete { _, _ -> if (result.isCancelled) request.session.finished = true }
        try {
            check(!request.session.finished && source.isCurrent() && method in api.methods) { "[interface:bridge_denied]" }
            val module = when (method) {
                in healthMethods -> stores.health
                "contacts.selected" -> stores.contacts
                "photos.authorizationStatus", "photos.items" -> stores.photos
                "music.authorizationStatus", "music.current" -> stores.music
                "location.authorizationStatus", "location.current", "location.isAuthorizedForWidgetUpdates" -> stores.location
                else -> error("[interface:bridge_denied]")
            }
            val options = method in setOf("photos.items", "location.current", "health.sleepSummary", "health.activitySummary", "health.workouts", "health.dailyStatistics")
            check(arguments == null || arguments == JSONObject.NULL || (options && arguments is JSONObject)) { "[interface:invalid_arguments]" }
            fun deliver(ok: Boolean, json: String?) {
                try {
                    if (request.session.finished || !source.isCurrent()) fail("[interface:identity_changed]")
                    else if (!ok) fail(runCatching { JSONTokener(json ?: "null").nextValue().toString() }.getOrDefault("[interface:data_failed]"))
                    else result.complete(JSONObject().put("ok", true).put("value", JSONTokener(json ?: "null").nextValue()).toString())
                } catch (_: Exception) { fail("[interface:invalid_response]") }
            }
            if (method.endsWith(".authorizationStatus") || method == "location.isAuthorizedForWidgetUpdates") deliver(true, module.call(request, method, null))
            else module.start(request, method, JSONObject().apply { if (arguments is JSONObject) put("options", arguments) }, ::deliver)
        } catch (error: Exception) { fail(error.message ?: "[interface:bridge_denied]") }
        return result
    }

    private fun notificationCall(method: String, arguments: Any?): CompletableFuture<String> {
        val result = CompletableFuture<String>()
        fun fail(message: String) { result.complete(JSONObject().put("ok", false).put("error", message.take(512)).toString()) }
        result.whenComplete { _, _ -> if (result.isCancelled) request.session.finished = true }
        try {
            check(!request.session.finished && source.isCurrent() && method in api.methods) { "[interface:bridge_denied]" }
            val payload = JSONObject()
            when (method) {
                "notifications.status", "notifications.pending" -> check(arguments == null || arguments == JSONObject.NULL)
                "notifications.schedule" -> {
                    check(currentActionLease() != null && arguments is JSONObject) { "[interface:user_action_required]" }
                    payload.put("options", arguments)
                }
                "notifications.cancel" -> {
                    check(currentActionLease() != null && arguments is String) { "[interface:user_action_required]" }
                    payload.put("key", arguments)
                }
                else -> error("[interface:bridge_denied]")
            }
            stores.notifications.start(request, method, payload) { ok, json ->
                try {
                    if (request.session.finished || !source.isCurrent()) fail("[interface:identity_changed]")
                    else if (!ok) fail(runCatching { JSONTokener(json ?: "null").nextValue().toString() }.getOrDefault("[interface:notification_failed]"))
                    else result.complete(JSONObject().put("ok", true).put("value", JSONTokener(json ?: "null").nextValue()).toString())
                } catch (_: Exception) { fail("[interface:invalid_response]") }
            }
        } catch (error: Exception) { fail(error.message ?: "[interface:bridge_denied]") }
        return result
    }

    private fun calendarCall(method: String, arguments: Any?): CompletableFuture<String> {
        val result = CompletableFuture<String>()
        fun fail(message: String) { result.complete(JSONObject().put("ok", false).put("error", message.take(512)).toString()) }
        result.whenComplete { _, _ -> if (result.isCancelled) request.session.finished = true }
        try {
            check(!request.session.finished && source.isCurrent() && method in api.methods) { "[interface:bridge_denied]" }
            if (method in setOf("calendar.create", "calendar.update", "calendar.delete", "calendar.requestAuthorization")) {
                check(currentActionLease() != null) { "[interface:user_action_required]" }
            }
            if (method in setOf("calendar.authorizationStatus", "calendar.calendars", "calendar.requestAuthorization")) {
                check(arguments == null || arguments == JSONObject.NULL) { "[interface:invalid_arguments]" }
            } else {
                check(arguments is JSONObject || (method == "calendar.events" && (arguments == null || arguments == JSONObject.NULL))) { "[interface:invalid_arguments]" }
            }
            fun deliver(ok: Boolean, json: String?) {
                try {
                    if (request.session.finished || !source.isCurrent()) fail("[interface:identity_changed]")
                    else if (!ok) fail(runCatching { JSONTokener(json ?: "null").nextValue().toString() }.getOrDefault("[interface:calendar_failed]"))
                    else result.complete(JSONObject().put("ok", true).put("value", JSONTokener(json ?: "null").nextValue()).toString())
                } catch (_: Exception) { fail("[interface:invalid_response]") }
            }
            if (method == "calendar.authorizationStatus") deliver(true, calendar.call(request, method, null))
            else calendar.start(request, method, JSONObject().apply { if (arguments is JSONObject) put("options", arguments) }, ::deliver)
        } catch (error: Exception) { fail(error.message ?: "[interface:bridge_denied]") }
        return result
    }

    private fun fetch(arguments: Any?): CompletableFuture<String> {
        val result = CompletableFuture<String>()
        fun fail(message: String) {
            result.complete(JSONObject().put("ok", false).put("error", message.take(512)).toString())
        }
        result.whenComplete { _, _ -> if (result.isCancelled) request.session.finished = true }
        try {
            check(!request.session.finished && source.isCurrent() && RuntimePolicy.hasPermission(request, "network")) { "[interface:bridge_denied]" }
            val job = arguments as? JSONObject ?: error("[interface:invalid_arguments]")
            AppServices.runtime.fetch.start(request, "http.request", job) { ok, json ->
                try {
                    if (request.session.finished || !source.isCurrent()) fail("[interface:identity_changed]")
                    else if (!ok) fail(runCatching { JSONTokener(json ?: "null").nextValue().toString() }.getOrDefault("[interface:network_failed]"))
                    else result.complete(JSONObject().put("ok", true)
                        .put("value", JSONTokener(json ?: "null").nextValue()).toString())
                } catch (error: Exception) { fail("[interface:invalid_response]") }
            }
        } catch (error: Exception) { fail(error.message ?: "[interface:bridge_denied]") }
        return result
    }

    private fun storage(method: String, arguments: Any?): Any {
        val args = arguments as? JSONArray ?: error("[interface:invalid_arguments]")
        check(arity[method] == args.length()) { "[interface:invalid_arguments]" }
        val payload = JSONObject()
        if (args.length() > 0) {
            val key = args.get(0) as? String ?: error("[interface:invalid_key]")
            check(key.isNotEmpty() && key.toByteArray(Charsets.UTF_8).size <= 256)
            payload.put("key", key)
        }
        val type = if (method.endsWith("JSON")) "j" else "s"
        fun value(index: Int): String = if (type == "j") {
            (args.get(index) as? JSONObject ?: error("[interface:invalid_arguments]")).toString()
        } else args.get(index) as? String ?: error("[interface:invalid_arguments]")
        val operation = when (method) {
            "getString", "getJSON" -> "get"
            "setString", "setJSON" -> { payload.put("t", type).put("v", value(1)); "set" }
            "compareAndSetString", "compareAndSetJSON" -> {
                payload.put("t", type).put("expected", value(1)).put("v", value(2)); "cas"
            }
            "remove", "keys", "clear" -> method
            else -> error("[interface:bridge_denied]")
        }
        val answer = AppServices.runtime.storage.callGuarded(request, "storage.$operation", payload.toString()) { source.isCurrent() } ?: "null"
        val decoded = JSONTokener(answer).nextValue()
        return if (operation == "get") {
            val stored = (decoded as? JSONObject)?.takeIf { it.optString("t") == type }?.optString("v")
            if (type == "j") stored?.let { JSONObject(it) } ?: JSONObject() else stored.orEmpty()
        } else decoded
    }

    override fun close() {
        request.session.finished = true
        executor.close()
    }
}

private data class NativeNode(val id: String, val tag: String, val props: JSONObject, val events: JSONObject,
                              val children: List<NativeNode>, val literal: String? = null) {
    val text: String get() = literal ?: children.joinToString("") { it.text }
    fun string(name: String): String = props.opt(name)?.takeUnless { it == JSONObject.NULL }?.toString().orEmpty()
    fun number(name: String, fallback: Float, min: Float, max: Float): Float =
        string(name).toFloatOrNull()?.takeIf { it.isFinite() }?.coerceIn(min, max) ?: fallback.coerceIn(min, max)
}
private data class NativeFrame(val revision: Long, val nodes: List<NativeNode>, val ackID: String?, val ackSequence: Int)

private fun decodeFrame(text: String): NativeFrame {
    val json = JSONObject(text)
    var count = 0
    fun nodes(value: Any?, parent: String, depth: Int): List<NativeNode> {
        val flattened = ArrayList<Any>()
        fun flatten(item: Any?, level: Int) {
            check(++count <= 4096 && level <= 48) { "[interface:tree_limit]" }
            if (item is JSONArray) for (i in 0 until item.length()) flatten(item.opt(i), level + 1)
            else if (item != null && item != JSONObject.NULL) flattened.add(item)
        }
        flatten(value, depth)
        val keys = HashSet<String>()
        return flattened.mapIndexed { index, item ->
            if (item is String) NativeNode("$parent/i:$index:text", "#text", JSONObject(), JSONObject(), emptyList(), item)
            else {
                val obj = item as? JSONObject ?: error("[interface:invalid_tree]")
                val tag = obj.getString("tag")
                check(tag.matches(Regex("[a-z][a-z0-9-]{0,31}")) && tag !in setOf("webview","iframe","html","script","embed","object"))
                val props = obj.getJSONObject("props")
                val events = obj.getJSONObject("events")
                check(props.length() <= 128)
                check(events.keys().asSequence().all { it in setOf("onClick","onInput","onChange","onSubmit") &&
                    events.getString(it).matches(Regex("e[0-9]+")) })
                val rawKey = props.opt("key")
                val key = if (rawKey == null) "i:$index" else {
                    check((rawKey is String || rawKey is Number) && rawKey.toString().length <= 128)
                    "k:$rawKey"
                }
                check(keys.add(key)) { "[interface:duplicate_key]" }
                val id = "$parent/${key.length}:$key:$tag"
                NativeNode(id, tag, props, events, nodes(obj.opt("children"), id, depth + 1))
            }
        }
    }
    val ack = json.optJSONObject("inputAck")
    return NativeFrame(json.getLong("revision"), nodes(json.get("tree"), "root", 0), ack?.optString("id"), ack?.optInt("sequence") ?: 0)
}

private data class NativeEvent(val id: String, val kind: String, val sequence: Int, val json: JSONObject)

@Composable
internal fun InterfaceScreen(navigation: NavController, installation: String) {
    val context = LocalContext.current.applicationContext
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var active by remember { mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) }
    var generation by remember(installation) { mutableIntStateOf(0) }
    key(installation, generation) {
        var session by remember { mutableStateOf<AndroidInterfaceSession?>(null) }
        var frame by remember { mutableStateOf<NativeFrame?>(null) }
        var failure by remember { mutableStateOf<String?>(null) }
        var ready by remember { mutableStateOf(false) }
        var suspended by remember { mutableStateOf(false) }
        var transitioning by remember { mutableStateOf(false) }
        var dispatching by remember { mutableStateOf(false) }
        val scope = rememberCoroutineScope()
        var completed by remember { mutableIntStateOf(0) }
        var sequence by remember { mutableIntStateOf(0) }
        var notice by remember { mutableStateOf<String?>(null) }
        val waiting = remember { mutableStateListOf<NativeEvent>() }
        fun stop() {
            ready = false; suspended = false; transitioning = false; dispatching = false
            waiting.clear()
            session?.close(); session = null; frame = null
            sequence = 0; completed = 0
        }
        fun accept(turn: InterfaceTurn, current: AndroidInterfaceSession) {
            if (session !== current) return
            if (current.closeRequested.get()) { stop(); navigation.popBackStack(); return }
            if (turn.error != null) { stop(); failure = turn.error; return }
            turn.frame?.let { text ->
                try { frame = decodeFrame(text) }
                catch (error: Exception) { stop(); failure = error.message ?: "Invalid native frame" }
            }
        }
        // The observer revokes foreground authority synchronously. Lifecycle
        // work is independent of the active-keyed startup/dispatch coroutines.
        fun changeSuspension(resume: Boolean) {
            val current = session ?: return
            if (transitioning) return
            transitioning = true
            // pause() sets the executor's foreground flag before queuing work.
            val first = if (resume) current.executor.resume() else current.executor.pause()
            scope.launch {
                var resuming = resume
                var future = first
                try {
                    while (session === current) {
                        val result = withContext(Dispatchers.IO) { future.get(8, TimeUnit.SECONDS) }
                        if (session !== current) return@launch
                        if (!result.accepted || result.error != null) {
                            stop(); failure = result.error ?: "Interface lifecycle transition failed."
                            return@launch
                        }
                        suspended = !resuming
                        accept(result, current)
                        if (session !== current) return@launch
                        if (active == suspended) {
                            resuming = active
                            future = if (resuming) current.executor.resume() else current.executor.pause()
                        } else {
                            transitioning = false
                            return@launch
                        }
                    }
                } catch (cancelled: CancellationException) {
                    if (session === current) stop()
                    throw cancelled
                } catch (error: Exception) {
                    if (session === current) { stop(); failure = error.message ?: "Interface lifecycle transition failed." }
                }
            }
        }
        DisposableEffect(lifecycle) {
            val observer = LifecycleEventObserver { _, _ ->
                val foreground = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                if (active != foreground) {
                    active = foreground
                    if (!foreground) {
                        waiting.clear(); completed = sequence
                        // A running turn or a resuming realm may contain stale
                        // continuations. Revoke and destroy rather than replay.
                        if (!ready || dispatching || (transitioning && suspended)) stop()
                        else if (!suspended && !transitioning) changeSuspension(false)
                    } else if (ready && suspended && !transitioning) changeSuspension(true)
                }
            }
            lifecycle.addObserver(observer)
            onDispose { lifecycle.removeObserver(observer); stop() }
        }
        LaunchedEffect(active) {
            if (!active || failure != null || session != null) return@LaunchedEffect
            var created: AndroidInterfaceSession? = null
            try {
                val source = withContext(Dispatchers.IO) { prepare(context, installation) }
                val current = AndroidInterfaceSession(context, source)
                created = current; session = current
                val started = withContext(Dispatchers.IO) { current.executor.start(source.prepared).get(8, TimeUnit.SECONDS) }
                accept(started, current)
                if (session === current) ready = started.accepted
            } catch (cancelled: CancellationException) {
                created?.close()
                if (session === created) stop()
                throw cancelled
            } catch (error: Exception) {
                stop(); failure = error.message ?: "Unable to open interface."
            }
        }
        LaunchedEffect(session, active, ready, suspended, transitioning) {
            val current = session ?: return@LaunchedEffect
            if (!active || !ready || suspended || transitioning) return@LaunchedEffect
            while (true) {
                snapshotFlow { waiting.isNotEmpty() }.first { it }
                val event = waiting.removeAt(0)
                dispatching = true
                val outcome = try {
                    withContext(Dispatchers.IO) { current.executor.dispatch(event.json).get(8, TimeUnit.SECONDS) }
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (error: Exception) { InterfaceTurn(false, null, error.message ?: "Interface action failed") }
                if (session !== current || !active) break
                dispatching = false
                accept(outcome, current)
                if (session === current) completed = maxOf(completed, event.sequence)
            }
        }
        fun send(node: NativeNode, kind: String, value: Any?, input: Boolean): Int {
            val current = frame ?: return 0
            if (!ready || !active || suspended || transitioning) return 0
            val id = node.events.optString(kind).takeIf { it.isNotEmpty() } ?: return 0
            val next = if (input) ++sequence else 0
            val json = JSONObject().put("revision", current.revision).put("kind", kind).put("id", id).put("value", value ?: JSONObject.NULL)
            if (next != 0) json.put("inputSequence", next)
            if (json.toString().toByteArray(Charsets.UTF_8).size > 64 * 1024) return 0
            if (kind == "onInput" && waiting.lastOrNull()?.let { it.id == id && it.kind == kind } == true) waiting.removeAt(waiting.lastIndex)
            if (waiting.size >= 64) { notice = "Interface input queue is full."; return 0 }
            waiting.add(NativeEvent(id, kind, next, json))
            return next
        }
        Box(Modifier.fillMaxSize().safeDrawingPadding()) {
            val current = frame
            val problem = failure
            when {
                problem != null -> Column(Modifier.align(Alignment.Center).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(problem)
                    Button(onClick = { generation++ }) { Text("Restart") }
                    TextButton(onClick = { navigation.popBackStack() }) { Text("Back to Widgets") }
                }
                current != null && ready -> Column(Modifier.fillMaxSize().padding(8.dp)) {
                    if (AppServices.library.findByInstallation(installation)?.permissions?.any { it in setOf("calendar", "photos", "music", "location", "notifications", "health", "contacts") } == true) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                            TextButton(onClick = { stop(); navigation.navigate("system-access") }) { Text("Data Access") }
                        }
                    }
                    val reader = remember(session) { session?.let { currentSession -> { path: String -> currentSession.readImage(path) } } }
                    CompositionLocalProvider(LocalInterfaceImageReader provides reader) {
                        NativeNodes(current.nodes, current, completed, active && !suspended && !transitioning, ::send)
                    }
                    notice?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                }
                else -> CircularProgressIndicator(Modifier.align(Alignment.Center))
            }
        }
    }
}

private val LocalInterfaceImageReader = staticCompositionLocalOf<((String) -> ByteArray?)?> { null }

@Composable
private fun NativeNodes(nodes: List<NativeNode>, frame: NativeFrame, completed: Int, active: Boolean,
                        send: (NativeNode, String, Any?, Boolean) -> Int) {
    for (node in nodes) key(node.id) { NativeControl(node, frame, completed, active, send) }
}

// Native Compose drawing; the shared frame validates chart data and the
// native boundary independently rejects malformed or unbounded values.
@Composable
private fun NativeChart(node: NativeNode, modifier: Modifier) {
    val type = node.string("type")
    val data = node.props.optJSONArray("data")
    val points = remember(type, data?.toString()) {
        if (type !in setOf("line", "bar", "pie") || data == null || data.length() !in 1..128) null
        else {
            val result = (0 until data.length()).mapNotNull { index ->
                val item = data.optJSONObject(index) ?: return@mapNotNull null
                val label = item.optString("label")
                val value = item.optDouble("value", Double.NaN)
                if (label.isEmpty() || label.length > 128 || !value.isFinite() ||
                    kotlin.math.abs(value) > 1e12 || (type == "pie" && value < 0)) null
                else label to value
            }
            result.takeIf { it.size == data.length() && it.map { point -> point.first }.distinct().size == it.size &&
                (type != "pie" || it.sumOf { point -> point.second } > 0) }
        }
    }
    if (points == null) {
        Text("Invalid chart data", modifier, color = MaterialTheme.colorScheme.error)
        return
    }
    val palette = listOf(MaterialTheme.colorScheme.primary, MaterialTheme.colorScheme.tertiary,
        Color(0xFF498E76), Color(0xFFD58B3D), Color(0xFF9871BE), Color(0xFFC76565))
    val axisColor = MaterialTheme.colorScheme.outline
    Column(modifier.widthIn(max = 480.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Canvas(Modifier.fillMaxWidth().height(200.dp)) {
            val margin = 12.dp.toPx()
            val w = (size.width - 2 * margin).coerceAtLeast(1f)
            val h = (size.height - 2 * margin).coerceAtLeast(1f)
            if (type == "pie") {
                val total = points.sumOf { it.second }
                val diameter = minOf(w, h)
                val topLeft = Offset((size.width - diameter) / 2, (size.height - diameter) / 2)
                var start = -90f
                points.forEachIndexed { index, point ->
                    val sweep = (360.0 * point.second / total).toFloat()
                    if (sweep > 0) drawArc(palette[index % palette.size], start, sweep, true, topLeft, Size(diameter, diameter))
                    start += sweep
                }
            } else {
                val min = minOf(0.0, points.minOf { it.second })
                val max = maxOf(0.0, points.maxOf { it.second }).let { if (it == min) min + 1 else it }
                fun y(value: Double) = margin + h * (1 - (value - min) / (max - min)).toFloat()
                val step = w / points.size
                val zero = y(0.0)
                drawLine(axisColor, Offset(margin, zero), Offset(margin + w, zero), 1.dp.toPx())
                var previous: Offset? = null
                points.forEachIndexed { index, point ->
                    val x = margin + step * (index + 0.5f)
                    val valueY = y(point.second)
                    if (type == "bar") {
                        drawRect(palette[index % palette.size], Offset(x - step * .375f, minOf(valueY, zero)),
                            Size((step * .75f).coerceAtLeast(1f), kotlin.math.abs(valueY - zero)))
                    } else {
                        val current = Offset(x, valueY)
                        previous?.let { drawLine(palette.first(), it, current, 2.dp.toPx()) }
                        drawCircle(palette.first(), 2.dp.toPx(), current)
                        previous = current
                    }
                }
            }
        }
        // Text legend keeps values available to accessibility services.
        points.forEachIndexed { index, point ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Box(Modifier.size(10.dp).background(palette[if (type == "line") 0 else index % palette.size]))
                Text("${point.first}: ${point.second}", style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NativeControl(node: NativeNode, frame: NativeFrame, completed: Int, active: Boolean,
                          send: (NativeNode, String, Any?, Boolean) -> Int) {
    val enabled = active && !node.props.optBoolean("disabled")
    val padding = node.number("padding", 0f, 0f, 128f).dp
    val spacing = node.number("spacing", 0f, 0f, 128f).dp
    val modifier = Modifier.padding(padding).then(if (node.string("frame") == "max") Modifier.fillMaxWidth() else Modifier)
    when (node.tag) {
        "vstack", "form" -> Column(modifier, verticalArrangement = Arrangement.spacedBy(spacing)) { NativeNodes(node.children, frame, completed, enabled, send) }
        "chartplot" -> NativeChart(node, modifier)
        "hstack" -> Row(modifier, horizontalArrangement = Arrangement.spacedBy(spacing)) { NativeNodes(node.children, frame, completed, enabled, send) }
        "zstack" -> Box(modifier) { NativeNodes(node.children, frame, completed, enabled, send) }
        "scrollview", "list" -> Column(modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(spacing)) { NativeNodes(node.children, frame, completed, enabled, send) }
        "section" -> Column(modifier, verticalArrangement = Arrangement.spacedBy(spacing)) {
            node.string("title").takeIf { it.isNotEmpty() }?.let { Text(it, style = MaterialTheme.typography.titleMedium) }
            NativeNodes(node.children, frame, completed, enabled, send)
        }
        "grid" -> {
            val columns = node.number("columns", 2f, 1f, 8f).toInt()
            Column(modifier, verticalArrangement = Arrangement.spacedBy(spacing)) {
                node.children.chunked(columns).forEach { cells ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(spacing)) {
                        cells.forEach { cell -> Box(Modifier.weight(1f)) { key(cell.id) { NativeControl(cell, frame, completed, enabled, send) } } }
                        repeat(columns - cells.size) { Spacer(Modifier.weight(1f)) }
                    }
                }
            }
        }
        "image" -> {
            val reader = LocalInterfaceImageReader.current
            val path = node.string("src")
            // Key the entire loading state to the reader and path so that a
            // recycled node cannot display an image from an older snapshot.
            val result = key(reader, path) {
                val loaded by produceState<Pair<Boolean, android.graphics.Bitmap?>>(false to null, reader, path) {
                    value = false to null
                    val decoded = withContext(Dispatchers.IO) {
                    val data = reader?.invoke(path) ?: return@withContext null
                    val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    android.graphics.BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
                    if (bounds.outMimeType !in setOf("image/png", "image/jpeg") || bounds.outWidth !in 1..4096 || bounds.outHeight !in 1..4096) return@withContext null
                    val options = android.graphics.BitmapFactory.Options().apply {
                        inSampleSize = when {
                            maxOf(bounds.outWidth, bounds.outHeight) > 2048 -> 4
                            maxOf(bounds.outWidth, bounds.outHeight) > 1024 -> 2
                            else -> 1
                        }
                    }
                        android.graphics.BitmapFactory.decodeByteArray(data, 0, data.size, options)
                    }
                    value = true to decoded
                }
                loaded
            }
            val width = if (node.props.has("width")) node.number("width", 240f, 1f, 480f).dp else null
            val height = if (node.props.has("height")) node.number("height", 160f, 1f, 320f).dp else null
            var imageModifier = modifier.widthIn(max = 480.dp).heightIn(max = 320.dp)
            if (width != null) imageModifier = imageModifier.width(width)
            if (height != null) imageModifier = imageModifier.height(height)
            val image = result.second
            if (image != null) androidx.compose.foundation.Image(bitmap = image.asImageBitmap(),
                contentDescription = node.string("accessibilityLabel"), modifier = imageModifier,
                contentScale = if (node.string("fit") == "cover" && width != null && height != null) ContentScale.Crop else ContentScale.Fit)
            else if (result.first) Text("Image unavailable", imageModifier)
            else Box(imageModifier, contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp)) }
        }
        "datepicker", "timepicker" -> {
            val context = LocalContext.current
            val date = runCatching { java.time.OffsetDateTime.parse(node.string("value")).atZoneSameInstant(java.time.ZoneId.systemDefault()) }.getOrNull()
            if (date == null) Text("Invalid date picker value", modifier)
            else OutlinedButton(onClick = {
                if (node.tag == "datepicker") android.app.DatePickerDialog(context, { _, year, month, day ->
                    val value = date.with(java.time.LocalDate.of(year, month + 1, day)).toOffsetDateTime().toString()
                    send(node, "onChange", value, true)
                }, date.year, date.monthValue - 1, date.dayOfMonth).show()
                else android.app.TimePickerDialog(context, { _, hour, minute ->
                    send(node, "onChange", date.withHour(hour).withMinute(minute).toOffsetDateTime().toString(), true)
                }, date.hour, date.minute, android.text.format.DateFormat.is24HourFormat(context)).show()
            }, modifier = modifier, enabled = enabled && node.events.has("onChange")) { Text(if (node.tag == "datepicker") date.toLocalDate().toString() else date.toLocalTime().toString()) }
        }
        "date" -> Text(runCatching { java.time.OffsetDateTime.parse(node.string("value")).atZoneSameInstant(java.time.ZoneId.systemDefault()).toLocalDate().toString() }.getOrDefault(node.text), modifier)
        "text", "#text", "label" -> Text(node.text, modifier, style = when(node.string("font")) {
            "title" -> MaterialTheme.typography.headlineSmall
            "headline" -> MaterialTheme.typography.titleMedium
            "caption" -> MaterialTheme.typography.bodySmall
            else -> MaterialTheme.typography.bodyMedium
        })
        "button" -> Button(onClick = { send(node, "onClick", null, false) }, modifier = modifier, enabled = enabled) { Text(node.text) }
        "textfield", "textarea" -> {
            val handler = if (node.events.has("onInput")) "onInput" else "onChange"
            val handlerToken = node.events.optString(handler)
            // A new handler token revokes the preceding input authority even
            // when the native control retains the same keyed identity.
            var draft by remember(handlerToken) { mutableStateOf(node.string("value")) }
            var pending by remember(handlerToken) { mutableIntStateOf(0) }
            var focused by remember { mutableStateOf(false) }
            LaunchedEffect(frame.revision, completed, focused, handlerToken) {
                if (pending > 0 && frame.ackID == handlerToken && frame.ackSequence >= pending) {
                    pending = 0; draft = node.string("value")
                } else {
                    if (pending > 0 && completed >= pending) pending = 0
                    if (pending == 0 && !focused) draft = node.string("value")
                }
            }
            OutlinedTextField(value = draft, onValueChange = {
                draft = it
                val seq = send(node, handler, it, true)
                if (seq > 0) pending = seq
            }, modifier = modifier.onFocusChanged { focused = it.isFocused }, enabled = enabled,
                singleLine = node.tag == "textfield", placeholder = { Text(node.string("placeholder")) })
        }
        "toggle", "checkbox" -> Row(modifier, verticalAlignment = Alignment.CenterVertically) {
            val checked = node.props.optBoolean("checked", node.props.optBoolean("value", false))
            val handler = if (node.events.has("onChange")) "onChange" else "onInput"
            if (node.tag == "toggle") Switch(checked, { send(node, handler, it, true) }, enabled = enabled)
            else Checkbox(checked, { send(node, handler, it, true) }, enabled = enabled)
            Text(node.text)
        }
        "slider" -> {
            val low = node.number("min", 0f, -1000000f, 999999f)
            val high = node.number("max", 100f, low + 1f, 1000000f)
            val step = node.number("step", 1f, 0.00001f, high - low)
            val inputToken = node.events.optString("onInput")
            val changeToken = node.events.optString("onChange")
            val value = node.number("value", low, low, high)
            fun snap(raw: Float): Float {
                if (raw >= high) return high
                return (low.toDouble() + kotlin.math.round((raw.toDouble() - low) / step) * step)
                    .coerceIn(low.toDouble(), high.toDouble()).toFloat()
            }
            var draft by remember(low, high, step, inputToken, changeToken) { mutableFloatStateOf(value) }
            var pending by remember(low, high, step, inputToken, changeToken) { mutableIntStateOf(0) }
            var dragging by remember(low, high, step, inputToken, changeToken) { mutableStateOf(false) }
            LaunchedEffect(frame.revision, completed, dragging, low, high, step, inputToken, changeToken) {
                if (pending > 0 && completed >= pending) pending = 0
                if (!dragging && pending == 0) draft = value
            }
            Slider(draft, { raw ->
                dragging = true
                draft = snap(raw)
                if (inputToken.isNotEmpty()) {
                    val seq = send(node, "onInput", draft.toDouble(), true)
                    if (seq > 0) pending = seq
                }
            }, modifier = modifier, enabled = enabled && (inputToken.isNotEmpty() || changeToken.isNotEmpty()),
                valueRange = low..high, onValueChangeFinished = {
                    if (dragging && changeToken.isNotEmpty()) {
                        val seq = send(node, "onChange", draft.toDouble(), true)
                        if (seq > 0) pending = seq
                    }
                    dragging = false
                })
        }
        "dialog", "sheet" -> {
            val dismiss = { if (enabled && node.events.has("onChange")) send(node, "onChange", false, false); Unit }
            val content: @Composable () -> Unit = {
                Column(Modifier.padding(16.dp).heightIn(max = 560.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(node.string("title"), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                        if (node.events.has("onChange")) TextButton(onClick = dismiss, enabled = enabled) { Text("Close") }
                    }
                    Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())) {
                        NativeNodes(node.children, frame, completed, enabled, send)
                    }
                }
            }
            if (node.tag == "sheet") {
                // The script remains the owner of open state. Drag/back
                // cannot independently hide a controlled native sheet.
                val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true,
                    confirmValueChange = { it != SheetValue.Hidden })
                ModalBottomSheet(onDismissRequest = dismiss, sheetState = sheetState, dragHandle = null,
                    properties = ModalBottomSheetProperties(shouldDismissOnBackPress = false)) { content() }
            } else Dialog(onDismissRequest = dismiss,
                properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false)) {
                Surface(shape = MaterialTheme.shapes.large) { content() }
            }
        }
        "select" -> {
            var expanded by remember { mutableStateOf(false) }
            val options = node.children.filter { it.tag == "option" }
            val selected = options.indexOfFirst { it.string("value") == node.string("value") }
            val selectable = enabled && node.events.has("onChange")
            val canSelect: (NativeNode) -> Boolean = { option -> selectable && !option.props.optBoolean("disabled") }
            if (node.string("presentation") == "tabs" && selected >= 0) {
                ScrollableTabRow(selectedTabIndex = selected, modifier = modifier) {
                    options.forEachIndexed { index, option ->
                        Tab(selected = index == selected, enabled = canSelect(option),
                            onClick = { if (canSelect(option)) send(node, "onChange", option.string("value"), false) }, text = { Text(option.text) })
                    }
                }
            } else if (node.string("presentation") == "sidebar") {
                Column(modifier.widthIn(min = 100.dp, max = 180.dp)) {
                    options.forEachIndexed { index, option ->
                        // A real disabled Button exposes the disabled state
                        // to accessibility services, not just a faded label.
                        if (index == selected) Button(onClick = { if (canSelect(option)) send(node, "onChange", option.string("value"), false) },
                            modifier = Modifier.fillMaxWidth(), enabled = canSelect(option)) { Text(option.text) }
                        else OutlinedButton(onClick = { if (canSelect(option)) send(node, "onChange", option.string("value"), false) },
                            modifier = Modifier.fillMaxWidth(), enabled = canSelect(option)) { Text(option.text) }
                    }
                }
            } else Box(modifier) {
                TextButton(onClick = { expanded = true }, enabled = selectable) {
                    Text(options.firstOrNull { it.string("value") == node.string("value") }?.text ?: node.string("value"))
                }
                DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
                    options.forEach { option -> DropdownMenuItem(text = { Text(option.text) }, enabled = canSelect(option), onClick = {
                        expanded = false
                        if (canSelect(option)) send(node, "onChange", option.string("value"), false)
                    }) }
                }
            }
        }
        "spacer" -> Spacer(modifier.size(8.dp))
        "divider" -> HorizontalDivider(modifier)
        "progress" -> {
            val value = node.number("value", 0f, 0f, 1f)
            fun meterColor(name: String, fallback: Color): Color {
                val raw = node.string(name)
                return if (raw.length == 7 && raw.startsWith("#"))
                    raw.drop(1).toLongOrNull(16)?.let { Color((0xFF000000L or it).toInt()) } ?: fallback
                else fallback
            }
            val color = meterColor("color", MaterialTheme.colorScheme.primary)
            val track = meterColor("trackColor", MaterialTheme.colorScheme.surfaceVariant)
            if (node.string("presentation") == "ring") {
                val diameter = node.number("diameter", 72f, 24f, 320f)
                CircularProgressIndicator(progress = { value }, modifier = modifier.size(diameter.dp),
                    color = color, trackColor = track, strokeWidth = node.number("thickness", 8f, 1f, diameter / 2).dp)
            } else LinearProgressIndicator(progress = { value }, modifier = modifier, color = color, trackColor = track)
        }
        else -> Text("Unsupported interface component: ${node.tag}", modifier, color = MaterialTheme.colorScheme.error)
    }
}

/** Native, ephemeral preview of editor text. Snapshot only; no saved storage,
 * host info, location, network, system actions or installation RPC at all. */
@Composable
internal fun NativeInterfacePreview(installation: String, draftPath: String, draft: String, onClose: () -> Unit) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val alive = remember { AtomicBoolean(true) }
    var executor by remember { mutableStateOf<NativeInterfaceExecutor?>(null) }
    var frame by remember { mutableStateOf<NativeFrame?>(null) }
    var failure by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(true) }
    var completed by remember { mutableIntStateOf(0) }
    var sequence by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    fun stop() {
        alive.set(false)
        executor?.close()
    }
    fun accept(turn: InterfaceTurn) {
        if (!alive.get()) return
        if (turn.error != null) { failure = turn.error; stop(); return }
        turn.frame?.let { frame = decodeFrame(it) }
    }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) { stop(); onClose() }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); stop() }
    }
    LaunchedEffect(Unit) {
        var created: NativeInterfaceExecutor? = null
        try {
            val prepared = withContext(Dispatchers.IO) {
                check(draft.toByteArray().size <= 512 * 1024) { "Draft exceeds the editor limit." }
                val source = AppServices.library.findByInstallation(installation) ?: error("Widget is no longer installed.")
                val paths = source.files.paths()
                check(paths.size <= 4096 && draftPath in paths) { "Package changed." }
                val text = linkedMapOf<String, String>()
                val binary = linkedMapOf<String, ByteArray>()
                var bytes = 0L
                for (path in paths) {
                    if (path.split('/').any { it.startsWith(".") || it.equals("__build", true) || it.equals("__compiled", true) }) continue
                    val content = if (path == draftPath) draft else if (PackageCompiler.isTextFile(path)) source.files.readText(path) else null
                    if (content == null) binary[path] = byteArrayOf()
                    else {
                        val count = content.toByteArray().size
                        bytes += count
                        check(count <= 2 * 1024 * 1024 && bytes <= 8 * 1024 * 1024) { "Preview package exceeds the resource budget." }
                        text[path] = content
                    }
                }
                // Preview an existing app.jsx even if its installed entry is
                // disabled. The temporary opt-in never reaches disk.
                val manifest = JSONObject(text["widget.json"] ?: error("A valid widget.json is required."))
                check("app.jsx" in text) { "Create app.jsx first." }
                if (!manifest.has("interface")) manifest.put("interface", JSONObject().put("entry", "app.jsx"))
                text["widget.json"] = manifest.toString()
                AppServices.runtime.compiler.prepareInterface(MemoryPackageFiles(text.toMap(), binary.toMap()))
            }
            if (!alive.get()) return@LaunchedEffect
            val current = NativeInterfaceExecutor(AppServices.runtime.scripts, { alive.get() }, IsolatedInterfaceRPC)
            created = current; executor = current
            val started = withContext(Dispatchers.IO) { current.start(prepared).get(8, TimeUnit.SECONDS) }
            if (!started.accepted && started.error == null) error("Preview could not start.")
            accept(started)
        } catch (cancelled: CancellationException) { created?.close(); throw cancelled }
        catch (error: Exception) { failure = error.message ?: "Preview failed."; stop() }
        finally { busy = false }
    }
    fun send(node: NativeNode, kind: String, value: Any?, input: Boolean): Int {
        val current = executor ?: return 0
        val snapshot = frame ?: return 0
        if (!alive.get() || busy) return 0
        val id = node.events.optString(kind).takeIf { it.isNotEmpty() } ?: return 0
        val next = if (input) ++sequence else 0
        val event = JSONObject().put("revision", snapshot.revision).put("kind", kind).put("id", id).put("value", value ?: JSONObject.NULL)
        if (next != 0) event.put("inputSequence", next)
        if (event.toString().toByteArray().size > 64 * 1024) return 0
        busy = true
        scope.launch {
            try {
                val turn = withContext(Dispatchers.IO) { current.dispatch(event).get(8, TimeUnit.SECONDS) }
                accept(turn); completed = maxOf(completed, next)
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) { failure = error.message ?: "Preview failed."; stop() }
            finally { busy = false }
        }
        return next
    }
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().padding(12.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text("Isolated interface preview", style = MaterialTheme.typography.titleMedium)
                    TextButton(onClick = onClose) { Text("Close") }
                }
                Text("Draft snapshot · simulated reads and temporary storage; no real writes", style = MaterialTheme.typography.bodySmall)
                HorizontalDivider()
                val problem = failure
                val current = frame
                if (problem != null) Text(problem, color = MaterialTheme.colorScheme.error)
                else if (current == null) CircularProgressIndicator()
                else Column(Modifier.weight(1f)) {
                    NativeNodes(current.nodes, current, completed, alive.get() && !busy, ::send)
                }
            }
        }
    }
}
