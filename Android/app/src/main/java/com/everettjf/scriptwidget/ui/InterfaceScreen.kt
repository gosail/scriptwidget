package com.everettjf.scriptwidget.ui

import android.annotation.SuppressLint
import android.content.Context
import android.util.Base64
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.RenderProcessGoneDetail
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.navigation.NavController
import com.everettjf.scriptwidget.AppServices
import com.everettjf.scriptwidget.InstalledPackage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.CancellationException
import org.json.JSONObject
import java.io.ByteArrayInputStream

internal fun InstalledPackage.hasInterface(): Boolean =
    !manifestUnreadable && manifest?.optJSONObject("interface")?.optString("entry") == "app.jsx"

internal fun InstalledPackage.interfaceDestination(): String =
    if (hasInterface()) "interface/${android.net.Uri.encode(installation)}"
    else "package/${android.net.Uri.encode(name)}"

private data class InterfaceSnapshot(val html: String, val babel: String, val files: JSONObject, val resources: JSONObject)

private fun snapshot(context: Context, installation: String): InterfaceSnapshot {
    val item = AppServices.library.findByInstallation(installation)
        ?: error("Widget is no longer installed.")
    check(item.hasInterface()) { "The interface is disabled." }
    val packageFiles = item.files
    AppServices.validatePackage(packageFiles)
    val files = JSONObject()
    val resources = JSONObject()
    val textExtensions = setOf("js", "jsx", "mjs", "json", "txt", "md", "csv", "html", "htm", "css", "svg")
    val mime = mapOf("png" to "image/png", "jpg" to "image/jpeg", "jpeg" to "image/jpeg",
        "gif" to "image/gif", "webp" to "image/webp", "woff" to "font/woff", "woff2" to "font/woff2",
        "ttf" to "font/ttf", "otf" to "font/otf")
    var total = 0L
    for (path in packageFiles.paths()) {
        val ext = path.substringAfterLast('.', "").lowercase()
        if (ext !in textExtensions && ext !in mime) continue
        val bytes = packageFiles.readBytes(path) ?: error("Unavailable package resource: $path")
        check(bytes.size <= 2 * 1024 * 1024) { "Resource too large: $path" }
        total += bytes.size
        check(total <= 8 * 1024 * 1024) { "Interface exceeds resource budget." }
        if (ext in textExtensions) {
            val text = Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(bytes)).toString()
            files.put(path, text)
        } else {
            resources.put(path, "data:${mime[ext]};base64,${Base64.encodeToString(bytes, Base64.NO_WRAP)}")
        }
    }
    check(files.has("app.jsx") && files.has("widget.json")) { "Missing interface files." }
    return InterfaceSnapshot(
        context.assets.open("interface-host.html").bufferedReader().use { it.readText() },
        context.assets.open("scriptwidget/core.js").bufferedReader().use { it.readText() },
        files, resources
    )
}

@Composable
internal fun InterfaceScreen(navigation: NavController, installation: String) {
    val context = LocalContext.current
    var generation by remember(installation) { mutableIntStateOf(0) }
    var loaded by remember(installation, generation) { mutableStateOf<InterfaceSnapshot?>(null) }
    var failure by remember(installation, generation) { mutableStateOf<String?>(null) }
    LaunchedEffect(installation, generation) {
        try {
            loaded = withContext(Dispatchers.IO) { snapshot(context.applicationContext, installation) }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (error: Exception) { failure = error.message ?: "Unable to open interface." }
    }
    Box(Modifier.fillMaxSize().safeDrawingPadding()) {
        val ready = loaded
        val problem = failure
        when {
            problem != null -> Column(Modifier.align(Alignment.Center).padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally) {
                Text(problem)
                Button(onClick = { generation += 1 }) { Text("Restart") }
                TextButton(onClick = { navigation.popBackStack() }) { Text("Back to Widgets") }
            }
            ready != null -> key(installation, generation) {
                AndroidView(factory = { createInterfaceWebView(it, ready) { failure = it } },
                    modifier = Modifier.fillMaxSize(), onRelease = { view ->
                        view.stopLoading()
                        view.webViewClient = WebViewClient()
                        view.destroy()
                    })
            }
            else -> CircularProgressIndicator(Modifier.align(Alignment.Center))
        }
    }
}

/** The app-only host exposes no JavascriptInterface and grants no native permissions.
 *  The same opaque-origin sandbox/worker used by the offline shared page runs package code.
 */
@SuppressLint("SetJavaScriptEnabled")
private fun createInterfaceWebView(context: Context, snapshot: InterfaceSnapshot, failure: (String) -> Unit): WebView {
    val host = "https://interface.scriptwidget.invalid/"
    fun quote(value: String): String = JSONObject.quote(value).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    val view = WebView(context)
    view.settings.apply {
        javaScriptEnabled = true
        allowFileAccess = false
        allowContentAccess = false
        domStorageEnabled = false
        javaScriptCanOpenWindowsAutomatically = false
        setSupportMultipleWindows(false)
        mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
    }
    var started = false
    view.webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            request.url.scheme !in setOf("about", "blob") || request.isForMainFrame

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (request.url.scheme in setOf("about", "blob", "data")) return null
            return WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (started || url != host) return
            started = true
            val route = """{"path":"/","params":{}}"""
            view.evaluateJavascript(
                "window.__swLaunchInterface(JSON.parse(" + quote(snapshot.files.toString()) + ")," +
                    quote(snapshot.babel) + ",JSON.parse(" + quote(route) + "),JSON.parse(" +
                    quote(snapshot.resources.toString()) + "));", null)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            failure("Interface process stopped. Restart to recover.")
            return true
        }
    }
    view.loadDataWithBaseURL(host, snapshot.html, "text/html", "UTF-8", null)
    return view
}
