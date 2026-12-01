package com.everettjf.scriptwidget.core.runtime

import com.everettjf.scriptwidget.core.js.JsHost
import com.everettjf.scriptwidget.core.js.QuickJs
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Host-authorized interface API. Never expose a generic NativeModule dispatcher.
 * The app must revalidate the current installation and grants on every call.
 * A null result is not a successful value: return a JSON {ok,value/error} envelope.
 */
interface InterfaceRPC {
    val methods: Set<String>
    fun invoke(method: String, arguments: Any?): CompletableFuture<String>
}

/** A preview gets no installation RPC capability, even when its draft
 * manifest declares every permission. Never forward a preview call to a
 * production storage, network or system service. */
object IsolatedInterfaceRPC : InterfaceRPC {
    override val methods: Set<String> = setOf("preview.local")
    override fun invoke(method: String, arguments: Any?): CompletableFuture<String> =
        CompletableFuture.completedFuture("""{"ok":false,"error":"[interface:preview_denied]"}""")
}

/** Native data only. No QuickJS object or callback crosses the engine thread. */
data class InterfaceTurn(val accepted: Boolean, val frame: String?, val error: String? = null)

/** One persistent QuickJS realm for app.jsx, separate from the one-shot widget executor.
 * All engine operations (including destruction and Promise jobs) run on one large-stack
 * thread. The caller must never block the main UI thread on a returned Future.
 */
class NativeInterfaceExecutor(
    private val scripts: SharedScripts,
    private val ownerIsCurrent: () -> Boolean,
    private val rpc: InterfaceRPC,
) : AutoCloseable {
    private val lane = Executors.newSingleThreadExecutor { work ->
        Thread(null, work, "scriptwidget-interface", 8L * 1024 * 1024)
    }
    private val closed = AtomicBoolean(false)
    private val busy = AtomicBoolean(false)
    private val foreground = AtomicBoolean(true)
    private val actionLease = java.util.concurrent.atomic.AtomicReference<String?>(null)
    fun currentActionLease(): String? = if (closed.get() || !foreground.get()) null else actionLease.get()
    private val methods = rpc.methods.toSet().also {
        require(it.size <= 64 && it.all { name -> name.matches(Regex("[a-z][A-Za-z0-9.]{0,63}")) })
    }
    private val token = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
    private data class Reply(val id: Int, val value: String)
    private val replies = LinkedBlockingQueue<Reply>()
    // All remaining fields are confined to the engine thread.
    private val pending = LinkedHashMap<Int, CompletableFuture<String>>()
    private var engine: QuickJs? = null
    private var phase = "idle"
    private var turn = ""
    private var completion: JSONObject? = null
    private var failure: String? = null
    private var latestFrame: String? = null
    private var lastRevision = 0L
    private var lastRPC = 0

    fun start(prepared: JSONObject, route: JSONObject = JSONObject()): CompletableFuture<InterfaceTurn> =
        submit("start", prepared.toString(), route.toString())

    fun dispatch(event: JSONObject): CompletableFuture<InterfaceTurn> =
        submit("dispatch", event.toString())

    /** Revoke background native authority immediately, before the JS lane catches up. */
    fun pause(): CompletableFuture<InterfaceTurn> {
        foreground.set(false)
        actionLease.set(null)
        if (busy.get()) close()
        return submit("pause")
    }

    fun resume(): CompletableFuture<InterfaceTurn> = submit("resume")

    private fun submit(kind: String, first: String? = null, second: String? = null): CompletableFuture<InterfaceTurn> {
        val result = CompletableFuture<InterfaceTurn>()
        if (closed.get() || !busy.compareAndSet(false, true)) {
            result.complete(InterfaceTurn(false, null, "[interface:busy_or_closed]"))
            return result
        }
        try {
            lane.execute {
                val outcome = try { runTurn(kind, first, second) }
                catch (error: Throwable) {
                    closed.set(true)
                    destroy()
                    InterfaceTurn(false, null, (error.message ?: "Interface execution failed").take(512))
                }
                actionLease.set(null)
                busy.set(false)
                result.complete(outcome)
                if (closed.get()) lane.shutdown()
            }
        } catch (error: Exception) {
            busy.set(false)
            result.complete(InterfaceTurn(false, null, "[interface:closed]"))
        }
        return result
    }

    private fun checkOwner() {
        check(!closed.get() && ownerIsCurrent()) { "[interface:identity_changed]" }
    }

    private fun initialize() {
        check(engine == null)
        val next = QuickJs(JsHost { operation, payload -> host(operation, payload) })
        engine = next
        next.setDeadline(TURN_MILLISECONDS)
        next.evaluate(scripts.text("interface-core.js"), "interface-core.js")
        next.evaluate("ScriptWidgetInterfaceCore.installQuickJSInterface(globalThis)", "interface-boot.js")
        check(next.call("__swInterfaceBoot", token, JSONArray(methods.sorted()).toString()) == "1")
    }

    private fun runTurn(kind: String, first: String?, second: String?): InterfaceTurn {
        checkOwner()
        val allowed = when (kind) {
            "start" -> phase == "idle" && foreground.get()
            "dispatch" -> phase == "ready" && foreground.get()
            "pause" -> phase == "ready"
            "resume" -> phase == "paused"
            else -> false
        }
        if (!allowed) return InterfaceTurn(false, null, "[interface:invalid_phase]")
        if (first != null) {
            val limit = if (kind == "start") 32 * 1024 * 1024 else 64 * 1024
            check(first.toByteArray(Charsets.UTF_8).size <= limit) { "[interface:payload_limit]" }
        }
        if (second != null) check(second.toByteArray(Charsets.UTF_8).size <= 8192) { "[interface:payload_limit]" }
        if (kind == "resume") foreground.set(true)
        turn = kind
        val eventKind = if (kind == "dispatch" && first != null) JSONObject(first).optString("kind") else ""
        actionLease.set(if (eventKind in setOf("onClick", "onSubmit")) java.util.UUID.randomUUID().toString() else null)
        completion = null; failure = null; latestFrame = null
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(TURN_MILLISECONDS)
        if (kind == "start") initialize()
        val current = checkNotNull(engine)
        val remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
        check(remaining > 0) { "[interface:timeout]" }
        current.setDeadline(remaining)
        check(current.call("__swInterfaceCommand", token, kind, first, second) == "1") { "[interface:command_denied]" }
        while (true) {
            check(!closed.get()) { "[interface:closed]" }
            check(System.nanoTime() < deadline) { "[interface:timeout]" }
            current.runJobs()
            failure?.let { error(it) }
            if (completion != null) break
            val reply = replies.poll(25, TimeUnit.MILLISECONDS) ?: continue
            if (pending.remove(reply.id) != null) {
                checkOwner()
                current.call("__swInterfaceCommand", token, "resolve", reply.id.toString(), reply.value)
            }
        }
        checkOwner()
        // Detached requests would retain stale operation authority. Fail closed.
        check(pending.isEmpty()) { "[interface:detached_rpc]" }
        current.setDeadline(0)
        val done = checkNotNull(completion)
        val accepted = done.optBoolean("ok")
        if (!accepted && kind != "dispatch") error(done.optString("detail").ifEmpty { "[interface:transition_failed]" })
        phase = when (kind) {
            "start", "resume" -> "ready"
            "pause" -> "paused"
            else -> phase
        }
        turn = ""
        return InterfaceTurn(accepted, latestFrame, done.optString("detail").takeIf { it.isNotEmpty() })
    }

    private fun host(operation: String, payload: String?): String? {
        checkOwner()
        check(turn.isNotEmpty()) { "[interface:no_operation]" }
        val data = payload.orEmpty()
        check(data.toByteArray(Charsets.UTF_8).size <= 1024 * 1024) { "[interface:payload_limit]" }
        when (operation) {
            "interface.frame" -> {
                check(foreground.get() && turn != "pause") { "[interface:paused]" }
                check(data.toByteArray(Charsets.UTF_8).size <= 512 * 1024)
                val frame = JSONObject(data)
                val revision = frame.getLong("revision")
                check(revision > lastRevision && frame.has("tree")) { "[interface:invalid_frame]" }
                lastRevision = revision; latestFrame = data
            }
            "interface.complete" -> {
                val done = JSONObject(data)
                check(completion == null && done.getString("kind") == turn && done.get("ok") is Boolean)
                completion = done
            }
            "interface.error" -> failure = data.take(512)
            "interface.invoke" -> {
                check(foreground.get() && turn != "pause") { "[interface:paused]" }
                val request = JSONObject(data)
                val id = request.getInt("id")
                val method = request.getString("method")
                check(id > lastRPC && pending.size < 16 && method in methods) { "[interface:bridge_denied]" }
                lastRPC = id
                val args = request.getString("args")
                check(args.toByteArray(Charsets.UTF_8).size <= 512 * 1024)
                val arguments = org.json.JSONTokener(args).nextValue()
                val future = rpc.invoke(method, arguments)
                pending[id] = future
                future.whenComplete { value, error ->
                    if (!closed.get()) {
                        val reply = if (error == null && value != null && value.toByteArray(Charsets.UTF_8).size <= 512 * 1024) value
                        else JSONObject().put("ok", false).put("error", "[interface:bridge_error]").toString()
                        replies.offer(Reply(id, reply))
                    }
                }
            }
            else -> error("[interface:bridge_denied]")
        }
        return null
    }

    private fun destroy() {
        pending.values.forEach { it.cancel(true) }
        pending.clear(); replies.clear()
        // No package callback may run without an active owner/turn permit.
        engine?.close()
        engine = null
        phase = "closed"; turn = ""
    }

    override fun close() {
        foreground.set(false)
        actionLease.set(null)
        if (closed.compareAndSet(false, true)) {
            // A failed turn may already be shutting the lane down; it owns disposal.
            try { lane.execute { destroy() } }
            catch (_: java.util.concurrent.RejectedExecutionException) { }
            finally { lane.shutdown() }
        }
    }

    companion object { private const val TURN_MILLISECONDS = 5000L }
}
