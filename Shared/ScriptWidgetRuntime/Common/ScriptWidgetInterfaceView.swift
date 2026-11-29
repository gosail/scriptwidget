import SwiftUI
import WebKit
import JavaScriptCore
import WidgetKit
#if os(macOS)
import AppKit
#endif

/// App target only: never loaded by WidgetKit or extension rendering.
@MainActor
enum ScriptWidgetInterfacePackage {
    static func isEnabled(_ package: ScriptWidgetPackage) -> Bool {
        package.readManifest()?.interface?.entry == "app.jsx"
    }

    static func resolve(_ route: ScriptWidgetInterfaceRoute) -> ScriptWidgetPackage? {
        let matches = sharedScriptManager.listScripts().filter {
            ScriptWidgetInterfaceRoute.owner(of: $0.package) == route.owner && isEnabled($0.package)
        }
        guard matches.count == 1, let package = matches.first?.package,
              let manifest = package.readManifest(),
              WidgetPackageManifestValidator.validate(manifest, package: package).isValid else { return nil }
        return package
    }

    struct Snapshot: Sendable {
        let files: [String: String]
        let resources: [String: String]
        let hostHTML: String
        let babel: String
    }

    nonisolated static func snapshot(_ package: ScriptWidgetPackage) throws -> Snapshot {
        func failure(_ message: String) -> NSError {
            NSError(domain: "ScriptWidget.Interface", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
        }
        guard let manifest = package.readManifest(), manifest.interface?.entry == "app.jsx",
              WidgetPackageManifestValidator.validate(manifest, package: package).isValid else {
            throw failure("The widget interface is disabled or its package is invalid.")
        }
        guard let pageURL = Bundle.main.url(forResource: "interface-host", withExtension: "html"),
              let html = try? String(contentsOf: pageURL, encoding: .utf8),
              let babel = ScriptManager.readBundleFile(bundle: "support", fileName: "core.js") else {
            throw failure("The interface runtime is unavailable in this build.")
        }
        var files: [String: String] = [:], resources: [String: String] = [:]
        let textExtensions: Set<String> = ["js", "jsx", "mjs", "json", "txt", "md", "csv", "html", "htm", "css", "svg"]
        let mime: [String: String] = ["png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp", "woff": "font/woff", "woff2": "font/woff2", "ttf": "font/ttf", "otf": "font/otf"]
        var total = 0
        let listed = package.listFiles()
        guard listed.count <= 4096 else { throw failure("The package contains too many files.") }
        for item in listed {
            let relative = item.relativePath
            let components = relative.split(separator: "/")
            guard !components.contains(where: { $0.hasPrefix(".") || ["__build", "__compiled"].contains($0.lowercased()) }) else { continue }
            let ext = item.path.pathExtension.lowercased()
            guard textExtensions.contains(ext) || mime[ext] != nil else { continue }
            guard let data = ScriptWidgetPackageFiles.read(root: package.path, relative: relative, maximumBytes: 2 * 1024 * 1024) else {
                throw failure("A package resource is unavailable or too large: \(relative)")
            }
            total += data.count
            guard total <= 8 * 1024 * 1024 else { throw failure("The interface package exceeds its resource budget.") }
            if textExtensions.contains(ext) {
                guard let value = String(data: data, encoding: .utf8) else { throw failure("Invalid UTF-8 resource: \(relative)") }
                files[relative] = value
            } else if let type = mime[ext] {
                resources[relative] = "data:\(type);base64,\(data.base64EncodedString())"
            }
        }
        guard files["app.jsx"] != nil, files["widget.json"] != nil, files[manifest.entry] != nil else {
            throw failure("Required interface files are unavailable.")
        }
        return Snapshot(files: files, resources: resources, hostHTML: html, babel: babel)
    }
}

@MainActor
final class ScriptWidgetInterfaceCoordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private let package: ScriptWidgetPackage
    private let snapshot: ScriptWidgetInterfacePackage.Snapshot
    private let route: [String: Any]
    private let report: (String) -> Void
    private var started = false
    private var closed = false
    private var active = true
    private let onClose: () -> Void
    private var storageContext: JSContext?
    private var lastReload: Date?
    private static let storageMethods: Set<String> = ["getString", "setString", "getJSON", "setJSON", "compareAndSetString", "compareAndSetJSON", "remove", "keys", "clear"]

    init(package: ScriptWidgetPackage, snapshot: ScriptWidgetInterfacePackage.Snapshot, route: [String: Any], report: @escaping (String) -> Void, onClose: @escaping () -> Void) {
        self.package = package
        self.snapshot = snapshot
        self.route = route
        self.report = report
        self.onClose = onClose
    }

    private func bridgeError(_ message: String) -> NSError {
        NSError(domain: "ScriptWidget.Interface", code: 2, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private func validateOwner(requireActive: Bool = true) throws {
        guard (!requireActive || active), !closed, let scope = package.managedScope,
              let binding = scope.binding, scope.role == .source,
              ScriptWidgetInterfaceRoute.owner(of: package) == binding.ownerID,
              let manifest = package.readManifest(), manifest.interface?.entry == "app.jsx",
              package.readFile(relativePath: "widget.json").0 == snapshot.files["widget.json"],
              package.readFile(relativePath: "app.jsx").0 == snapshot.files["app.jsx"] else {
            throw bridgeError("[interface:identity_changed] Reopen this widget.")
        }
        try scope.validate(name: package.name)
    }

    private var methods: [String] {
        var result = ["ui.close"]
        // Discover capabilities independently of foreground state; dispatch
        // still requires an active, current installation on every request.
        if (try? validateOwner(requireActive: false)) != nil {
            result += ["ui.url", "ui.reloadWidget"]
            result += Self.storageMethods.sorted().map { "storage." + $0 }
        }
        return result
    }

    private func storage(_ method: String, args: [Any]) throws -> Any {
        guard Self.storageMethods.contains(method),
              JSONSerialization.isValidJSONObject(args),
              let bytes = try? JSONSerialization.data(withJSONObject: args), bytes.count <= 512 * 1024 else {
            throw bridgeError("[interface:invalid_arguments]")
        }
        let counts = ["getString": 1, "setString": 2, "getJSON": 1, "setJSON": 2, "compareAndSetString": 3, "compareAndSetJSON": 3, "remove": 1, "keys": 0, "clear": 0]
        guard counts[method] == args.count else { throw bridgeError("[interface:invalid_arguments]") }
        if !args.isEmpty {
            guard let key = args[0] as? String, !key.isEmpty, key.utf8.count <= ScriptWidgetRuntimeStorage.maximumKeyBytes else {
                throw bridgeError("[interface:invalid_key]")
            }
            if method.hasSuffix("String"), !args.dropFirst().allSatisfy({ $0 is String }) { throw bridgeError("[interface:invalid_arguments]") }
            if method.hasSuffix("JSON"), !args.dropFirst().allSatisfy({ $0 is [String: Any] }) { throw bridgeError("[interface:invalid_arguments]") }
        }
        if storageContext == nil {
            guard let context = JSContext(), let manifest = package.readManifest(),
                  let main = snapshot.files[manifest.entry] else { throw bridgeError("[interface:storage_unavailable]") }
            let state = ScriptWidgetRunningState(package: package)
            try state.captureManagedEntry(main)
            guard state.executionSnapshot != nil, state.isCurrentExecution else { throw bridgeError("[interface:storage_unavailable]") }
            context.scriptWidgetRunningState = state
            context["$storage"] = ScriptWidgetRuntimeStorage.self
            storageContext = context
        }
        guard let context = storageContext, context.scriptWidgetRunningState?.isCurrentExecution == true else {
            throw bridgeError("[interface:identity_changed]")
        }
        context.exception = nil
        let value = context.objectForKeyedSubscript("$storage")?.invokeMethod(method, withArguments: args)
        if let exception = context.exception {
            context.exception = nil
            throw bridgeError(exception.toString() ?? "[interface:storage_unavailable]")
        }
        guard let value, !value.isUndefined, !value.isNull, let result = value.toObject() else {
            throw bridgeError("[interface:storage_unavailable]")
        }
        return result
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        // WebKit exposes handlers to subframes too. Only the trusted main
        // document can invoke this narrow bridge; subframes always fail closed.
        guard message.name == "interfaceHost", message.frameInfo.isMainFrame, started, active, !closed,
              let body = message.body as? [String: Any], Set(body.keys) == Set(["method", "args"]),
              let method = body["method"] as? String, methods.contains(method) else {
            replyHandler(nil, "[interface:bridge_denied]"); return
        }
        do {
            if method == "ui.close" {
                replyHandler(true, nil)
                DispatchQueue.main.async { [weak self] in self?.onClose() }
                return
            }
            try validateOwner()
            if method == "ui.url" {
                guard let args = body["args"] as? [String: Any], let path = args["path"] as? String,
                      let params = args["params"] as? [String: Any],
                      let url = ScriptWidgetInterfaceRoute.makeURL(package: package, path: path, params: params) else {
                    throw bridgeError("[interface:invalid_route]")
                }
                replyHandler(url.absoluteString, nil)
            } else if method == "ui.reloadWidget" {
                if let lastReload, Date().timeIntervalSince(lastReload) < 15 { replyHandler(false, nil); return }
                lastReload = Date()
                WidgetCenter.shared.reloadAllTimelines()
                replyHandler(true, nil)
            } else if method.hasPrefix("storage."), let args = body["args"] as? [Any] {
                let value = try storage(String(method.dropFirst("storage.".count)), args: args)
                replyHandler(value, nil)
            } else { throw bridgeError("[interface:bridge_denied]") }
        } catch { replyHandler(nil, String(error.localizedDescription.prefix(512))) }
    }

    func setActive(_ value: Bool, webView: WKWebView) {
        guard !closed, value != active else { return }
        active = value
        if started { webView.evaluateJavaScript(value ? "window.__swResumeInterface?.();" : "window.__swPauseInterface?.();", completionHandler: nil) }
    }

    func invalidate(_ webView: WKWebView) {
        closed = true
        storageContext?.scriptWidgetRunningState?.executionSession.cancel(.explicit)
        storageContext = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "interfaceHost", contentWorld: .page)
        webView.evaluateJavaScript("window.__swCloseInterface?.();", completionHandler: nil)
        webView.stopLoading(); webView.navigationDelegate = nil
    }

    func makeWebView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "interfaceHost")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.loadHTMLString(snapshot.hostHTML, baseURL: nil)
        return webView
    }

    // The outer page is trusted app code. Child documents are opaque-origin
    // and unprivileged. External navigation and popups are denied everywhere.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let frame = navigationAction.targetFrame else {
            decisionHandler(.cancel); return
        }
        let about = url.absoluteString == "about:blank" || url.absoluteString == "about:srcdoc"
        let childBlob = !frame.isMainFrame && url.scheme?.lowercased() == "blob"
        decisionHandler(frame.isMainFrame ? (!started && url.absoluteString == "about:blank" ? .allow : .cancel) : (about || childBlob ? .allow : .cancel))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !started, !closed else { return }
        started = true
        webView.callAsyncJavaScript(
            "return await window.__swLaunchInterface(files,babel,route,resources,methods,active);",
            arguments: ["files": snapshot.files, "babel": snapshot.babel, "route": route, "resources": snapshot.resources, "methods": methods, "active": active],
            in: nil, in: .page
        ) { [weak self] result in
            guard self?.closed == false else { return }
            switch result {
            case .success(let value):
                if (value as? Bool) != true { self?.report("The interface did not start. Check app.jsx and try again.") }
            case .failure(let error): self?.report(error.localizedDescription)
            }
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        report("The interface process stopped. You can restart it.")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        report(error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        report(error.localizedDescription)
    }
}

#if os(iOS)
private struct ScriptWidgetInterfaceWebView: UIViewRepresentable {
    let package: ScriptWidgetPackage
    let active: Bool
    let onClose: () -> Void
    let snapshot: ScriptWidgetInterfacePackage.Snapshot
    let route: [String: Any]
    let report: (String) -> Void
    func makeCoordinator() -> ScriptWidgetInterfaceCoordinator { .init(package: package, snapshot: snapshot, route: route, report: report, onClose: onClose) }
    func makeUIView(context: Context) -> WKWebView { context.coordinator.makeWebView() }
    func updateUIView(_ uiView: WKWebView, context: Context) { context.coordinator.setActive(active, webView: uiView) }
    static func dismantleUIView(_ uiView: WKWebView, coordinator: ScriptWidgetInterfaceCoordinator) {
        coordinator.invalidate(uiView)
    }
}
#elseif os(macOS)
private struct ScriptWidgetInterfaceWebView: NSViewRepresentable {
    let package: ScriptWidgetPackage
    let active: Bool
    let onClose: () -> Void
    let snapshot: ScriptWidgetInterfacePackage.Snapshot
    let route: [String: Any]
    let report: (String) -> Void
    func makeCoordinator() -> ScriptWidgetInterfaceCoordinator { .init(package: package, snapshot: snapshot, route: route, report: report, onClose: onClose) }
    func makeNSView(context: Context) -> WKWebView { context.coordinator.makeWebView() }
    func updateNSView(_ nsView: WKWebView, context: Context) { context.coordinator.setActive(active, webView: nsView) }
    static func dismantleNSView(_ nsView: WKWebView, coordinator: ScriptWidgetInterfaceCoordinator) {
        coordinator.invalidate(nsView)
    }
}
#endif

struct ScriptWidgetInterfaceView: View {
    let package: ScriptWidgetPackage
    var route: [String: Any] = ["path": "/", "params": [:]]
    var onClose: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var snapshot: ScriptWidgetInterfacePackage.Snapshot?
    @State private var failure: String?
    @State private var generation = UUID()
    @State private var loadTask: Task<Void, Never>?

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                if let failure {
                    VStack(spacing: 12) {
                        Text("Couldn’t Open Interface").font(.headline)
                        Text(failure).font(.caption).multilineTextAlignment(.center)
                        Button("Restart", action: load)
                    }.padding().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let snapshot {
                    ScriptWidgetInterfaceWebView(package: package, active: scenePhase == .active, onClose: close, snapshot: snapshot, route: route, report: { failure = $0 })
                        .id(generation)
                } else {
                    ProgressView("Opening interface…").frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
#if os(iOS)
            // Host-controlled recovery/exit remains accessible even when the
            // package's own page is stuck. No mandatory top navigation bar.
            Button { close() } label: {
                Image(systemName: "chevron.backward").font(.body.weight(.semibold))
                    .padding(12).background(.regularMaterial, in: Circle())
            }
            .accessibilityLabel("Back to Widgets")
            .padding(12)
#endif
        }
        .task { load() }
        .onDisappear { loadTask?.cancel() }
    }

    private func close() {
        if let onClose { onClose() } else { dismiss() }
    }

    @MainActor private func load() {
        loadTask?.cancel()
        failure = nil; snapshot = nil
        let token = UUID()
        generation = token
        let source = package
        loadTask = Task {
            do {
                let next = try await Task.detached(priority: .userInitiated) { try ScriptWidgetInterfacePackage.snapshot(source) }.value
                guard !Task.isCancelled, generation == token else { return }
                snapshot = next
            } catch {
                guard !Task.isCancelled, generation == token else { return }
                failure = error.localizedDescription
            }
        }
    }
}

#if os(macOS)
@MainActor
enum ScriptWidgetInterfaceWindow {
    private static var controller: NSWindowController?
    static func open(_ package: ScriptWidgetPackage, route: [String: Any] = ["path": "/", "params": [:]]) {
        controller?.close()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 680),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.title = package.name
        window.contentView = NSHostingView(rootView: ScriptWidgetInterfaceView(package: package, route: route, onClose: { [weak window] in window?.performClose(nil) }))
        window.isReleasedWhenClosed = false
        window.center()
        let next = NSWindowController(window: window)
        controller = next
        next.showWindow(nil)
        window.makeKeyAndOrderFront(nil)
        if package.readManifest()?.interface?.presentation == .fullscreen { window.toggleFullScreen(nil) }
    }
}
#endif
