import SwiftUI
import WebKit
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

    struct Snapshot {
        let files: [String: String]
        let resources: [String: String]
        let hostHTML: String
        let babel: String
    }

    static func snapshot(_ package: ScriptWidgetPackage) throws -> Snapshot {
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
            guard !components.contains(where: { $0.hasPrefix(".") || $0.lowercased() == "__build" }) else { continue }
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
final class ScriptWidgetInterfaceCoordinator: NSObject, WKNavigationDelegate {
    private let snapshot: ScriptWidgetInterfacePackage.Snapshot
    private let route: [String: Any]
    private let report: (String) -> Void
    private var started = false

    init(snapshot: ScriptWidgetInterfacePackage.Snapshot, route: [String: Any], report: @escaping (String) -> Void) {
        self.snapshot = snapshot
        self.route = route
        self.report = report
    }

    func makeWebView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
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
        decisionHandler(about || childBlob ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !started else { return }
        started = true
        webView.callAsyncJavaScript(
            "return await window.__swLaunchInterface(files,babel,route,resources);",
            arguments: ["files": snapshot.files, "babel": snapshot.babel, "route": route, "resources": snapshot.resources],
            in: nil, in: .page
        ) { [weak self] result in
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
    let snapshot: ScriptWidgetInterfacePackage.Snapshot
    let route: [String: Any]
    let report: (String) -> Void
    func makeCoordinator() -> ScriptWidgetInterfaceCoordinator { .init(snapshot: snapshot, route: route, report: report) }
    func makeUIView(context: Context) -> WKWebView { context.coordinator.makeWebView() }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
    static func dismantleUIView(_ uiView: WKWebView, coordinator: ScriptWidgetInterfaceCoordinator) {
        uiView.evaluateJavaScript("window.__swCloseInterface?.();", completionHandler: nil)
        uiView.stopLoading(); uiView.navigationDelegate = nil
    }
}
#elseif os(macOS)
private struct ScriptWidgetInterfaceWebView: NSViewRepresentable {
    let snapshot: ScriptWidgetInterfacePackage.Snapshot
    let route: [String: Any]
    let report: (String) -> Void
    func makeCoordinator() -> ScriptWidgetInterfaceCoordinator { .init(snapshot: snapshot, route: route, report: report) }
    func makeNSView(context: Context) -> WKWebView { context.coordinator.makeWebView() }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
    static func dismantleNSView(_ nsView: WKWebView, coordinator: ScriptWidgetInterfaceCoordinator) {
        nsView.evaluateJavaScript("window.__swCloseInterface?.();", completionHandler: nil)
        nsView.stopLoading(); nsView.navigationDelegate = nil
    }
}
#endif

struct ScriptWidgetInterfaceView: View {
    let package: ScriptWidgetPackage
    var route: [String: Any] = ["path": "/", "params": [:]]
    @Environment(\.dismiss) private var dismiss
    @State private var snapshot: ScriptWidgetInterfacePackage.Snapshot?
    @State private var failure: String?
    @State private var generation = UUID()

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
                    ScriptWidgetInterfaceWebView(snapshot: snapshot, route: route, report: { failure = $0 })
                        .id(generation)
                } else {
                    ProgressView("Opening interface…").frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
#if os(iOS)
            // Host-controlled recovery/exit remains accessible even when the
            // package's own page is stuck. No mandatory top navigation bar.
            Button { dismiss() } label: {
                Image(systemName: "chevron.backward").font(.body.weight(.semibold))
                    .padding(12).background(.regularMaterial, in: Circle())
            }
            .accessibilityLabel("Back to Widgets")
            .padding(12)
#endif
        }
        .task { load() }
    }

    @MainActor private func load() {
        failure = nil; snapshot = nil
        do { snapshot = try ScriptWidgetInterfacePackage.snapshot(package); generation = UUID() }
        catch { failure = error.localizedDescription }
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
        window.contentView = NSHostingView(rootView: ScriptWidgetInterfaceView(package: package, route: route))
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
