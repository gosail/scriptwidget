import SwiftUI
import JavaScriptCore
import WidgetKit
import ImageIO
import Charts
#if os(macOS)
import AppKit
#endif

struct ScriptWidgetInterfaceDraft: Identifiable, Sendable {
    let id = UUID()
    let path: String
    let content: String
}

/// App target only: never loaded by WidgetKit or extension rendering.
@MainActor
enum ScriptWidgetInterfacePackage {
    static func isEnabled(_ package: ScriptWidgetPackage) -> Bool {
        package.readManifest()?.interface?.entry == "app.jsx"
    }

    /// Create the entry only when absent; disabling never deletes source.
    static func toggle(_ package: ScriptWidgetPackage) -> (Bool, String) {
        guard !package.readonly, let scope = package.managedScope, scope.role == .source,
              (try? scope.validate(name: package.name)) != nil,
              package.readManifest() != nil,
              let raw = ScriptWidgetPackageFiles.read(root: package.path, relative: "widget.json", maximumBytes: 2 * 1024 * 1024),
              var object = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
              let names = ScriptWidgetPackageFiles.list(root: package.path) else { return (false, "A current installed package and valid widget.json are required.") }
        let enable = !isEnabled(package)
        if enable {
            let aliases = names.filter { $0.lowercased() == "app.jsx" }
            guard aliases.isEmpty || aliases == ["app.jsx"], object["interface"] == nil else { return (false, "Repair ambiguous app.jsx or interface configuration first.") }
            if aliases.isEmpty {
                let created = package.writeFile(relativePath: "app.jsx", content: "$render(<vstack><text>Interface</text></vstack>);")
                guard created.0 else { return created }
            } else {
                guard ScriptWidgetPackageFiles.read(root: package.path, relative: "app.jsx", maximumBytes: 512 * 1024) != nil else { return (false, "Existing app.jsx cannot be read.") }
            }
            object["interface"] = ["entry": "app.jsx"]
        } else { object.removeValue(forKey: "interface") }
        guard ScriptWidgetPackageFiles.read(root: package.path, relative: "widget.json", maximumBytes: 2 * 1024 * 1024) == raw,
              let data = try? JSONSerialization.data(withJSONObject: object),
              let manifest = try? JSONDecoder().decode(WidgetPackageManifest.self, from: data) else { return (false, "Manifest changed; reopen the editor.") }
        return package.writeManifest(manifest)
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


}

/// Data-only frames. No JSValue or engine context is retained by SwiftUI.
struct NativeInterfaceNode: Identifiable {
    let id: String
    let tag: String
    let props: [String: Any]
    let events: [String: String]
    let children: [NativeInterfaceNode]
    let literal: String?
    var text: String { literal ?? children.map(\.text).joined() }

    /// The shared runtime allows one modal per frame. Preserve inherited
    /// disabled state when the dialog is presented outside its layout parent.
    static func dialog(in nodes: [NativeInterfaceNode], enabled: Bool = true) -> (node: NativeInterfaceNode, enabled: Bool)? {
        for node in nodes {
            let active = enabled && node.props["disabled"] as? Bool != true
            if node.tag == "dialog" { return (node, active) }
            if let found = dialog(in: node.children, enabled: active) { return found }
        }
        return nil
    }
    func string(_ name: String) -> String {
        if let value = props[name] as? String { return value }
        if let value = props[name] as? NSNumber { return value.stringValue }
        return ""
    }
    func number(_ name: String, _ fallback: Double, min: Double, max: Double) -> Double {
        let value = (props[name] as? NSNumber)?.doubleValue ?? Double(string(name)) ?? fallback
        let bounded = value.isFinite ? value : fallback
        return Swift.min(max, Swift.max(min, bounded))
    }

    /// Only bounded, data-only style values reach the existing Widget modifiers.
    /// In particular no image or link properties are passed to these modifiers.
    var nativeStyleProps: [AnyHashable: Any] {
        var result: [AnyHashable: Any] = [:]
        func parts(_ name: String) -> [String] { string(name).split(separator: ",").map(String.init) }
        func finite(_ text: String, _ low: Double, _ high: Double) -> Bool {
            guard let n = Double(text) else { return false }
            return n.isFinite && n >= low && n <= high
        }
        let pad = parts("padding")
        if (pad.count == 1 || pad.count == 4) && pad.allSatisfy({ finite($0, 0, 128) }) {
            result["padding"] = pad.joined(separator: ",")
        } else if pad.count == 2, ["top","leading","bottom","trailing","all","horizontal","vertical"].contains(pad[0]), finite(pad[1], 0, 128) {
            result["padding"] = pad.joined(separator: ",")
        }
        let frame = parts("frame")
        let alignments = ["center","leading","trailing","top","bottom","topLeading","topTrailing","bottomLeading","bottomTrailing"]
        let dimension: (String) -> Bool = { $0 == "max" || finite($0, 0, 10_000) }
        if (frame.count == 1 && dimension(frame[0])) ||
            (frame.count == 2 && dimension(frame[0]) && (dimension(frame[1]) || (frame[0] == "max" && alignments.contains(frame[1])))) ||
            (frame.count == 3 && dimension(frame[0]) && dimension(frame[1]) && alignments.contains(frame[2])) {
            result["frame"] = frame.joined(separator: ",")
        }
        let fonts = ["largeTitle","title","title2","title3","headline","subheadline","body","callout","footnote","caption","caption2"]
        let weights = ["ultraLight","thin","light","regular","medium","semibold","bold","heavy","black"]
        let designs = ["monospaced","rounded","serif","default"]
        let font = parts("font")
        if !font.isEmpty, (fonts.contains(font[0]) || finite(font[0], 6, 128)),
           (font.count == 1 || font.count == 2 && weights.contains(font[1]) ||
            font.count == 3 && weights.contains(font[1]) && designs.contains(font[2])) {
            result["font"] = font.joined(separator: ",")
        }
        if weights.contains(string("fontWeight")) { result["fontWeight"] = string("fontWeight") }
        if designs.contains(string("fontDesign")) { result["fontDesign"] = string("fontDesign") }
        let foreground = string("color").isEmpty ? string("foreground") : string("color")
        func simpleColor(_ value: String) -> Bool {
            value.range(of: "^#?[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$", options: .regularExpression) != nil ||
                ["black","white","red","green","blue","orange","yellow","gray","purple","pink","clear","primary","secondary"].contains(value)
        }
        if simpleColor(foreground) { result["color"] = foreground }
        if simpleColor(string("background")) { result["background"] = string("background") }
        let corner = props["corner"] != nil ? "corner" : "cornerRadius"
        if props[corner] != nil { result["corner"] = number(corner, 0, min: 0, max: 128) }
        if props["opacity"] != nil { result["opacity"] = number("opacity", 1, min: 0, max: 1) }
        return result
    }

    static func decode(_ tree: Any) throws -> [NativeInterfaceNode] {
        var count = 0
        func siblings(_ value: Any, depth: Int, parent: String) throws -> [NativeInterfaceNode] {
            guard depth <= 48 else { throw invalid() }
            var values: [Any] = []
            func flatten(_ item: Any, _ level: Int) throws {
                count += 1
                guard count <= 4096, level <= 48 else { throw invalid() }
                if let array = item as? [Any] {
                    for child in array { try flatten(child, level + 1) }
                } else if !(item is NSNull) { values.append(item) }
            }
            try flatten(value, depth)
            var keys = Set<String>()
            return try values.enumerated().map { index, item in
                if let text = item as? String {
                    return NativeInterfaceNode(id: parent + "/i:\(index):text", tag: "#text", props: [:], events: [:], children: [], literal: text)
                }
                guard let node = item as? [String: Any], let tag = node["tag"] as? String,
                      tag.range(of: "^[a-z][a-z0-9-]{0,31}$", options: .regularExpression) != nil,
                      !["webview", "iframe", "html", "script", "embed", "object"].contains(tag),
                      let props = node["props"] as? [String: Any], props.count <= 128,
                      let events = node["events"] as? [String: String],
                      events.allSatisfy({ ["onClick", "onInput", "onChange", "onSubmit"].contains($0.key) &&
                          $0.value.range(of: "^e[0-9]+$", options: .regularExpression) != nil }) else { throw invalid() }
                if let rawKey = props["key"] {
                    guard (rawKey is String || rawKey is NSNumber), String(describing: rawKey).utf8.count <= 512 else { throw invalid() }
                }
                let key = props["key"].map { "k:" + String(describing: $0) } ?? "i:\(index)"
                guard keys.insert(key).inserted else { throw invalid() }
                // Length-prefix identities avoid ambiguity when a key contains separators.
                let id = parent + "/\(key.utf8.count):" + key + ":" + tag
                let children = try siblings(node["children"] ?? [], depth: depth + 1, parent: id)
                return NativeInterfaceNode(id: id, tag: tag, props: props, events: events, children: children, literal: nil)
            }
        }
        return try siblings(tree, depth: 0, parent: "root")
    }
    static func invalid() -> NSError {
        NSError(domain: "ScriptWidget.Interface", code: 3, userInfo: [NSLocalizedDescriptionKey: "[interface:invalid_tree]"])
    }
}

struct NativeInterfaceFrame {
    let revision: Int
    let nodes: [NativeInterfaceNode]
    let inputAckID: String?
    let inputAckSequence: Int?
    init(_ json: String) throws {
        guard json.utf8.count <= 512 * 1024,
              let data = json.data(using: .utf8),
              let frame = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let revision = frame["revision"] as? Int, revision > 0,
              let tree = frame["tree"] else { throw NativeInterfaceNode.invalid() }
        self.revision = revision
        if let ack = frame["inputAck"] as? [String: Any], let id = ack["id"] as? String,
           let sequence = ack["sequence"] as? Int, sequence > 0 {
            inputAckID = id; inputAckSequence = sequence
        } else { inputAckID = nil; inputAckSequence = nil }
        nodes = try NativeInterfaceNode.decode(tree)
    }
}

/// One JSContext per interface, isolated from the WidgetKit renderer. All
/// engine access is serialized on the existing execution callback lane.
/// Native APIs are deliberately limited until their persistent lifetimes are audited.
private final class NativeInterfaceActionLease: @unchecked Sendable {
    private let lock = NSLock()
    private var lease: UUID?
    private var validate: (() -> Bool)?
    func begin(_ token: UUID, validate: @escaping () -> Bool) {
        lock.lock(); defer { lock.unlock() }
        lease = token; self.validate = validate
    }
    func revoke() {
        lock.lock(); defer { lock.unlock() }
        lease = nil; validate = nil
    }
    var current: UUID? {
        lock.lock(); let token = lease; let check = validate; lock.unlock()
        guard let token, check?() == true else { return nil }
        lock.lock(); defer { lock.unlock() }
        return lease == token ? token : nil
    }
}

private final class NativeInterfaceEngine: @unchecked Sendable {
    private let package: ScriptWidgetPackage
    private let draft: ScriptWidgetInterfaceDraft?
    private let state: ScriptWidgetRunningState
    private let actionLease: NativeInterfaceActionLease
    private let report: (String) -> Void
    private let publish: (NativeInterfaceFrame) -> Void
    private let onClose: () -> Void
    private var context: JSContext?
    private var driver: JSValue?
    private var storageObject: JSValue?
    private var sourceFiles: [String: String] = [:]
    private var lastReload: Date?
    private let lock = NSLock()
    private var operation: UUID?
    private var foreground = true
    private var queue: DispatchQueue { state.executionSession.callbackQueue }
    private static let storageMethods: Set<String> = ["getString", "setString", "getJSON", "setJSON", "compareAndSetString", "compareAndSetJSON", "remove", "keys", "clear"]


    init(package: ScriptWidgetPackage, draft: ScriptWidgetInterfaceDraft? = nil, publish: @escaping (NativeInterfaceFrame) -> Void,
         report: @escaping (String) -> Void, onClose: @escaping () -> Void) {
        self.package = package; self.draft = draft
        let lease = NativeInterfaceActionLease()
        self.actionLease = lease
        self.state = ScriptWidgetRunningState(package: draft == nil ? package : ScriptWidgetPackage.unavailable(), interfaceActionLease: { lease.current })
        self.publish = publish
        self.report = report
        self.onClose = onClose
    }

    private func bridgeError(_ message: String) -> NSError {
        NSError(domain: "ScriptWidget.Interface", code: 2, userInfo: [NSLocalizedDescriptionKey: message])
    }
    private func validateOwner() throws {
        if draft != nil {
            guard state.executionSession.isActive else { throw bridgeError("[interface:closed]") }
            return
        }
        guard state.isCurrentExecution, let scope = package.managedScope,
              let binding = scope.binding, scope.role == .source,
              ScriptWidgetInterfaceRoute.owner(of: package) == binding.ownerID,
              let manifest = package.readManifest(), manifest.interface?.entry == "app.jsx",
              sourceFiles["widget.json"] != nil, sourceFiles["app.jsx"] != nil else {
            throw bridgeError("[interface:identity_changed] Reopen this widget.")
        }
        try scope.validate(name: package.name)
        // Compare the complete public text snapshot against primary files,
        // never a stale build-cache fallback. Additions also invalidate it.
        let listed = package.listFiles()
        guard listed.count <= 4096 else { throw bridgeError("[interface:identity_changed] Reopen this widget.") }
        let visible = Set(listed.filter { item in
            !item.relativePath.split(separator: "/").contains(where: {
                $0.hasPrefix(".") || ["__build", "__compiled"].contains($0.lowercased())
            }) && ["js", "jsx", "mjs", "json", "txt", "md", "csv"].contains(item.path.pathExtension.lowercased())
        }.map { $0.relativePath })
        guard visible == Set(sourceFiles.keys) else { throw bridgeError("[interface:identity_changed] Reopen this widget.") }
        for (path, captured) in sourceFiles {
            guard let bytes = ScriptWidgetPackageFiles.read(root: package.path, relative: path, maximumBytes: 2 * 1024 * 1024),
                  String(data: bytes, encoding: .utf8) == captured else {
                throw bridgeError("[interface:identity_changed] Reopen this widget.")
            }
        }
    }

    private var operationAllowed: Bool {
        lock.lock(); defer { lock.unlock() }
        return operation != nil
    }

    func setForeground(_ active: Bool) {
        lock.lock(); foreground = active; if !active { actionLease.revoke() }; lock.unlock()
    }
    private var foregroundAllowed: Bool {
        lock.lock(); defer { lock.unlock() }
        return foreground
    }

    private func budget(_ seconds: TimeInterval, userAction: Bool = false) -> UUID {
        let token = UUID()
        let manifest = sourceFiles["widget.json"]
        let primary = package
        lock.lock()
        operation = token
        actionLease.revoke()
        if draft == nil, userAction, foreground, let manifest {
            actionLease.begin(token) {
                // Re-read the primary manifest, not the captured build copy.
                guard let bytes = ScriptWidgetPackageFiles.read(root: primary.path, relative: "widget.json", maximumBytes: 2 * 1024 * 1024) else { return false }
                return String(data: bytes, encoding: .utf8) == manifest
            }
        }
        lock.unlock()
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self, self.finish(token) else { return }
            self.state.executionSession.cancel(.timeout)
            self.report("[interface:timeout] The interface exceeded its execution budget.")
            self.queue.async { self.release() }
        }
        return token
    }
    @discardableResult private func finish(_ token: UUID) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard operation == token else { return false }
        operation = nil
        actionLease.revoke()
        return true
    }
    private func fail(_ message: String) {
        state.executionSession.cancel(.explicit)
        lock.lock(); operation = nil; actionLease.revoke(); lock.unlock()
        report(String(message.prefix(512)))
        queue.async { [weak self] in self?.release() }
    }
    private func release() {
        // Cancellation is sticky; callbacks cannot re-enter user code after close.
        _ = driver?.invokeMethod("close", withArguments: [])
        driver = nil; storageObject = nil
        context?.exceptionHandler = nil; context?.scriptWidgetRunningState = nil
        context = nil
        sourceFiles.removeAll()
    }
    func stop() {
        state.executionSession.cancel(.explicit)
        lock.lock(); operation = nil; actionLease.revoke(); lock.unlock()
        queue.async { self.release() }
    }

    private func json(_ value: Any) throws -> String {
        guard JSONSerialization.isValidJSONObject(value) else { throw bridgeError("[interface:invalid_payload]") }
        let data = try JSONSerialization.data(withJSONObject: value)
        guard let text = String(data: data, encoding: .utf8) else { throw bridgeError("[interface:invalid_payload]") }
        return text
    }

    private func prepare() throws -> [String: Any] {
        let captured: ScriptWidgetPackage
        var entry: String
        if let draft {
            guard draft.content.utf8.count <= 512 * 1024, let manifest = package.readManifest(),
                  let scope = package.managedScope, scope.role == .source else { throw bridgeError("Invalid preview source.") }
            try scope.validate(name: package.name)
            entry = manifest.entry
            captured = package
        } else {
            guard let manifest = package.readManifest(), manifest.interface?.entry == "app.jsx",
                  WidgetPackageManifestValidator.validate(manifest, package: package).isValid,
                  let main = package.readFile(relativePath: manifest.entry).0 else {
                throw bridgeError("The widget interface is disabled or invalid.")
            }
            try state.captureManagedEntry(main)
            guard state.executionSnapshot != nil, state.isCurrentExecution else {
                throw bridgeError("[interface:identity_changed] Reload the widget.")
            }
            entry = manifest.entry
            captured = state.package
        }
        let listed = captured.listFiles()
        guard listed.count <= 4096,
              let babel = ScriptWidgetSupportScriptCache.read("core.js", loader: {
                  ScriptManager.readBundleFile(bundle: "support", fileName: "core.js")
              }) else { throw bridgeError("The interface compiler is unavailable.") }
        var total = 0
        for item in listed {
            let path = item.relativePath
            guard !path.split(separator: "/").contains(where: {
                $0.hasPrefix(".") || ["__build", "__compiled"].contains($0.lowercased())
            }), ["js", "jsx", "mjs", "json", "txt", "md", "csv"].contains(item.path.pathExtension.lowercased()) else { continue }
            guard state.executionSession.isActive,
                  let bytes = ScriptWidgetPackageFiles.read(root: captured.path, relative: path, maximumBytes: 2 * 1024 * 1024),
                  let text = String(data: bytes, encoding: .utf8) else { throw bridgeError("Unavailable interface resource: \(path)") }
            total += bytes.count
            guard total <= 8 * 1024 * 1024 else { throw bridgeError("Interface resources exceed the size budget.") }
            sourceFiles[path] = text
        }
        if let draft {
            guard let previous = sourceFiles[draft.path],
                  total - previous.utf8.count + draft.content.utf8.count <= 8 * 1024 * 1024 else { throw bridgeError("Invalid draft path or resource budget.") }
            sourceFiles[draft.path] = draft.content
            guard let raw = sourceFiles["widget.json"], var manifest = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] else { throw bridgeError("Invalid preview manifest.") }
            if manifest["interface"] == nil { manifest["interface"] = ["entry":"app.jsx"] }
            guard let config = manifest["interface"] as? [String: Any], config["entry"] as? String == "app.jsx",
                  let data = try? JSONSerialization.data(withJSONObject: manifest),
                  let decoded = try? JSONDecoder().decode(WidgetPackageManifest.self, from: data), decoded.entry != "app.jsx",
                  sourceFiles[decoded.entry] != nil else { throw bridgeError("Invalid preview entry configuration.") }
            entry = decoded.entry
            sourceFiles["widget.json"] = String(decoding: data, as: UTF8.self)
        }
        guard let source = sourceFiles["app.jsx"] else { throw bridgeError("Missing app.jsx") }
        try validateOwner()
        func compile(_ input: String) throws -> String {
            guard state.executionSession.isActive else { throw bridgeError("[interface:cancelled]") }
            if let error = ScriptWidgetRuntimeContract.validateSource(input) { throw bridgeError(error.displayMessage) }
            let key = ScriptWidgetTranspileCache.key(for: input, babelFingerprint: ScriptWidgetCompiler.fingerprint)
            if let cached = ScriptWidgetTranspileCache.get(key) { return cached }
            switch ScriptWidgetCompiler.compile(input, babelContent: babel) {
            case .success(let code): ScriptWidgetTranspileCache.set(key, code); return code
            case .failure(let error): throw bridgeError(error.displayMessage)
            }
        }
        let code = try compile(ScriptWidgetCompiler.wrappedSource(source))
        var imports: [String: Any] = [:]
        var moduleBytes = 0
        for (path, text) in sourceFiles where path != entry && path != "app.jsx" &&
            ["js", "jsx", "mjs"].contains(URL(fileURLWithPath: path).pathExtension.lowercased()) {
            guard state.executionSession.isActive, imports.count < 128 else { throw bridgeError("[interface:import_limit]") }
            do {
                let module = try compile(text)
                moduleBytes += text.utf8.count + module.utf8.count
                guard moduleBytes <= 8 * 1024 * 1024 else { throw bridgeError("[interface:import_limit]") }
                imports[path] = ["ok": true, "code": module]
            } catch {
                guard moduleBytes <= 8 * 1024 * 1024 else { throw error }
                imports[path] = ["ok": false, "message": error.localizedDescription]
            }
        }
        // Foundation-backed values can be captured on the execution lane.
        // Screen, appearance and other UI-dependent data require a separate
        // window snapshot; don't substitute fake defaults.
        if draft != nil { return ["ok": true, "interface": ["entry": "app.jsx"], "code": code, "imports": imports, "fileSnapshot": sourceFiles] }
        let hostInfo: [String: Any] = [
            "system": [
                "appInfo": ScriptWidgetRuntimeSystem.appInfo() ?? [:],
                "locale": ScriptWidgetRuntimeSystem.locale(),
                "preferredLanguages": ScriptWidgetRuntimeSystem.preferredLanguages(),
                "timeZone": ScriptWidgetRuntimeSystem.timeZone() ?? [:],
                "is24HourClock": ScriptWidgetRuntimeSystem.is24HourClock(),
                "calendarInfo": ScriptWidgetRuntimeSystem.calendarInfo() ?? [:],
                "systemUptime": ScriptWidgetRuntimeSystem.systemUptime(),
                "memory": ScriptWidgetRuntimeSystem.memory() ?? [:],
                "thermalState": ScriptWidgetRuntimeSystem.thermalState(),
                "lowPowerMode": ScriptWidgetRuntimeSystem.lowPowerMode(),
                "platform": ScriptWidgetRuntimeSystem.platform(),
                "processName": ScriptWidgetRuntimeSystem.processName(),
                "osVersionString": ScriptWidgetRuntimeSystem.osVersionString(),
                "processorCount": ScriptWidgetRuntimeSystem.processorCount(),
                "activeProcessorCount": ScriptWidgetRuntimeSystem.activeProcessorCount()
            ] as [String: Any],
            "device": [
                "language": ScriptWidgetRuntimeDevice.language(),
                "totalDiskSpace": ScriptWidgetRuntimeDevice.totalDiskSpace(),
                "freeDiskSpace": ScriptWidgetRuntimeDevice.freeDiskSpace()
            ] as [String: Any]
        ]
        return ["ok": true, "interface": ["entry": "app.jsx"], "code": code, "imports": imports, "fileSnapshot": sourceFiles, "hostInfo": hostInfo]
    }

    func start(routeJSON: String, complete: @escaping (Bool) -> Void) {
        queue.async { [self] in
            let preparation = budget(40)
            do {
                let prepared = try prepare()
                guard finish(preparation), state.isCurrentExecution else { return }
                guard let url = Bundle.main.url(forResource: "interface-core", withExtension: "js"),
                      let core = try? String(contentsOf: url, encoding: .utf8),
                      let context = JSContext() else { throw bridgeError("Native interface runtime unavailable.") }
                self.context = context
                context.scriptWidgetRunningState = state
                context["console"] = ScriptWidgetRuntimeConsole.self
                context["$console"] = ScriptWidgetRuntimeConsole.self
                if draft != nil {
                    context.evaluateScript("for (const name of ['Storage','HTTP','Calendar','Reminders','Photos','Music','Location','Health','Contacts','Notifications']) globalThis['__native'+name] = null;")
                } else {
                context["__nativeStorage"] = ScriptWidgetRuntimeStorage.self
                storageObject = context.objectForKeyedSubscript("__nativeStorage")
                // Capture existing JSExport services in a trusted closure. The
                // exported objects themselves must never become script globals.
                context["__nativeHTTP"] = ScriptWidgetRuntimeHttp.self
                context["__nativeCalendar"] = ScriptWidgetRuntimeCalendar.self
                context["__nativeReminders"] = ScriptWidgetRuntimeReminders.self
                context["__nativePhotos"] = ScriptWidgetRuntimePhotos.self
                context["__nativeMusic"] = ScriptWidgetRuntimeMusic.self
                context["__nativeLocation"] = ScriptWidgetRuntimeLocation.self
                context["__nativeHealth"] = ScriptWidgetRuntimeHealth.self
                context["__nativeContacts"] = ScriptWidgetRuntimeContacts.self
                context["__nativeNotifications"] = ScriptWidgetRuntimeNotifications.self
                }
                // Capture the trusted evaluator before installing the existing
                // guarded dynamic-code wrappers. Only host-compiled source enters it.
                let evaluator = context.evaluateScript(#"""
                    (function(AsyncFunction, nativeEval, http, calendar, reminders, photos, music, location, health, contacts, notifications) {
                        const parse = JSON.parse, stringify = JSON.stringify;
                        const methods = Object.freeze({
                            "calendar.authorizationStatus": () => calendar.authorizationStatus(),
                            "calendar.calendars": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return calendar.calendars(); },
                            "calendar.events": args => calendar.events(args),
                            "calendar.create": args => calendar.create(args),
                            "calendar.update": args => calendar.update(args),
                            "calendar.delete": args => calendar.delete(args),
                            "calendar.requestAuthorization": args => {
                                if (args !== null) throw Error("[interface:invalid_arguments]");
                                if (calendar.authorizationStatus() !== "authorized") throw Error("[interface:authorization_required] Use the native interface access controls.");
                                return true;
                            },
                            "reminders.authorizationStatus": () => reminders.authorizationStatus(),
                            "reminders.lists": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return reminders.lists(); },
                            "reminders.items": args => reminders.items(args),
                            "reminders.create": args => reminders.create(args),
                            "reminders.update": args => reminders.update(args),
                            "reminders.setCompleted": args => reminders.setCompleted(args),
                            "reminders.delete": args => reminders.delete(args),
                            "reminders.requestAuthorization": args => {
                                if (args !== null) throw Error("[interface:invalid_arguments]");
                                if (reminders.authorizationStatus() !== "authorized") throw Error("[interface:authorization_required] Use the native interface access controls.");
                                return true;
                            },
                            "photos.authorizationStatus": () => photos.authorizationStatus(),
                            "photos.items": args => photos.items(args),
                            "music.authorizationStatus": () => music.authorizationStatus(),
                            "music.current": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return music.current(); },
                            "location.authorizationStatus": () => location.authorizationStatus(),
                            "location.current": args => location.current(args),
                            "location.isAuthorizedForWidgetUpdates": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return location.isAuthorizedForWidgetUpdates(); },
                            "health.authorizationStatus": () => health.authorizationStatus(),
                            "health.stepCountToday": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return health.stepCountToday(); },
                            "health.activeEnergyToday": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return health.activeEnergyToday(); },
                            "health.heartRateLatest": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return health.heartRateLatest(); },
                            "health.sleepSummary": args => health.sleepSummary(args),
                            "health.activitySummary": args => health.activitySummary(args),
                            "health.workouts": args => health.workouts(args),
                            "health.dailyStatistics": args => health.dailyStatistics(args),
                            "contacts.selected": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return contacts.selected(); },
                            "notifications.status": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return notifications.status(); },
                            "notifications.pending": args => { if (args !== null) throw Error("[interface:invalid_arguments]"); return notifications.pending(); },
                            "notifications.schedule": args => notifications.schedule(args),
                            "notifications.cancel": args => { if (typeof args !== "string") throw Error("[interface:invalid_arguments]"); return notifications.cancel(args); },
                            "http.request": job => {
                                if (!job || typeof job.url !== "string") throw Error("[interface:invalid_arguments]");
                                const params = {};
                                if (job.headers !== undefined) params.headers = job.headers;
                                if (job.timeout !== undefined) params.timeoutInterval = job.timeout;
                                if (job.base64 === true) params.responseType = "base64";
                                if (job.body !== undefined) {
                                    if (typeof job.body !== "string") throw Error("[interface:invalid_arguments]");
                                    if (job.jsonBody === true) {
                                        const body = parse(job.body);
                                        if (body && typeof body === "object" && !Array.isArray(body)) params.body = body;
                                        else {
                                            params.body = job.body;
                                            params.headers = {...params.headers};
                                            if (!Object.keys(params.headers).some(name => name.toLowerCase() === "content-type")) params.headers["Content-Type"] = "application/json";
                                        }
                                    } else params.body = job.body;
                                }
                                switch (job.method) {
                                case "GET": return job.metadata === true ? http.getResponse(job.url, params) : http.get(job.url, params);
                                case "POST": return http.post(job.url, params);
                                case "PUT": return http.put(job.url, params);
                                case "PATCH": return http.patch(job.url, params);
                                case "DELETE": return http.delete(job.url, params);
                                default: throw Error("[interface:invalid_arguments]");
                                }
                            }
                        });
                        return function(core, publish, invoke, grants, fail, authorize) {
                            const request = async (method, json) => {
                                if (!Object.hasOwn(methods, method)) return invoke(method, json);
                                const token = authorize(method);
                                if (!token) throw Error("[interface:bridge_denied]");
                                const args = parse(json);
                                if (method.endsWith(".authorizationStatus") && args !== null) throw Error("[interface:invalid_arguments]");
                                if ((["calendar.events","reminders.items","photos.items","location.current","health.sleepSummary","health.activitySummary","health.workouts","health.dailyStatistics"].includes(method)) &&
                                    args !== null && (typeof args !== "object" || Array.isArray(args))) throw Error("[interface:invalid_arguments]");
                                if (["calendar.create","calendar.update","calendar.delete","reminders.create","reminders.update","reminders.setCompleted","reminders.delete","notifications.schedule"].includes(method) &&
                                    (!args || typeof args !== "object" || Array.isArray(args))) throw Error("[interface:invalid_arguments]");
                                const value = await methods[method](args);
                                if (authorize(method) !== token) throw Error("[interface:cancelled]");
                                return stringify({ok:true,value:value ?? null});
                            };
                            return core.createNativeInterfaceDriver({
                                evaluate: function(code, globals) {
                                    for (const [key,value] of Object.entries(globals))
                                        Object.defineProperty(globalThis,key,{value,writable:false,configurable:false});
                                    return new AsyncFunction(...Object.keys(globals),code)(...Object.values(globals));
                                },
                                evaluateImport: code => nativeEval(code),
                                publish, invoke: request, methods: grants, onError: fail
                            });
                        };
                    })(Object.getPrototypeOf(async function(){}).constructor, eval, __nativeHTTP, __nativeCalendar, __nativeReminders, __nativePhotos, __nativeMusic, __nativeLocation, __nativeHealth, __nativeContacts, __nativeNotifications)
                    """#)
                context.evaluateScript("delete globalThis.__nativeStorage; delete globalThis.__nativeHTTP; delete globalThis.__nativeCalendar; delete globalThis.__nativeReminders; delete globalThis.__nativePhotos; delete globalThis.__nativeMusic; delete globalThis.__nativeLocation; delete globalThis.__nativeHealth; delete globalThis.__nativeContacts; delete globalThis.__nativeNotifications;")
                guard ["__nativeStorage", "__nativeHTTP", "__nativeCalendar", "__nativeReminders", "__nativePhotos", "__nativeMusic", "__nativeLocation", "__nativeHealth", "__nativeContacts", "__nativeNotifications"].allSatisfy({
                    context.objectForKeyedSubscript($0)?.isUndefined == true
                }) else { throw bridgeError("[interface:bridge_exposed]") }
                ScriptWidgetExecutionGuard.install(on: context, session: state.executionSession,
                                                   operationAllowed: { [weak self] in self?.operationAllowed == true })
                context.evaluateScript(core)
                let sendFrame: @convention(block) (String) -> Void = { [weak self] json in
                    guard let self, self.operationAllowed, self.foregroundAllowed, self.state.executionSession.isActive else { return }
                    do {
                        try self.validateOwner()
                        self.publish(try NativeInterfaceFrame(json))
                    } catch { self.fail(error.localizedDescription) }
                }
                let invoke: @convention(block) (String, String) -> String = { [weak self] method, args in
                    self?.invoke(method, argsJSON: args) ?? #"{"ok":false,"error":"[interface:closed]"}"#
                }
                let problem: @convention(block) (String) -> Void = { [weak self] message in self?.fail(message) }
                let authorize: @convention(block) (String) -> String = { [weak self] method in
                    self?.authorizationToken(for: method) ?? ""
                }
                guard let authorizationValue = JSValue(object: authorize, in: context),
                      let publishValue = JSValue(object: sendFrame, in: context),
                      let invokeValue = JSValue(object: invoke, in: context),
                      let errorValue = JSValue(object: problem, in: context),
                      let factory = evaluator,
                      let coreValue = context.objectForKeyedSubscript("ScriptWidgetInterfaceCore"),
                      let driver = factory.call(withArguments: [coreValue, publishValue, invokeValue, self.methods, errorValue, authorizationValue]),
                      !driver.isUndefined, !driver.isNull else { throw bridgeError("Native interface driver unavailable.") }
                self.driver = driver
                context.exceptionHandler = { [weak self] _, error in
                    self?.fail(ScriptWidgetRuntime.describeException(error))
                }
                let token = budget(5)
                let done: @convention(block) (Bool, String) -> Void = { [weak self] ok, error in
                    guard let self, self.finish(token), self.state.executionSession.isActive else { return }
                    if ok { complete(true) } else { self.fail(error); complete(false) }
                }
                guard let callback = JSValue(object: done, in: context) else { throw bridgeError("Interface callback unavailable.") }
                _ = driver.invokeMethod("start", withArguments: [try json(prepared), routeJSON, callback])
            } catch {
                finish(preparation)
                fail(error.localizedDescription)
                complete(false)
            }
        }
    }

    func dispatch(_ eventJSON: String, complete: @escaping (Bool) -> Void) {
        queue.async { [self] in
            guard let driver, let context, state.executionSession.isActive, foregroundAllowed, !operationAllowed else { complete(false); return }
            do { try validateOwner() }
            catch { fail(error.localizedDescription); complete(false); return }
            let event = (try? JSONSerialization.jsonObject(with: Data(eventJSON.utf8))) as? [String: Any]
            let kind = event?["kind"] as? String
            let token = budget(5, userAction: kind == "onClick" || kind == "onSubmit")
            let done: @convention(block) (Bool, String) -> Void = { [weak self] ok, error in
                guard let self, self.finish(token), self.state.executionSession.isActive else { return }
                if !ok && !error.isEmpty { self.fail(error) }
                complete(ok)
            }
            guard let callback = JSValue(object: done, in: context) else { finish(token); complete(false); return }
            _ = driver.invokeMethod("dispatch", withArguments: [eventJSON, callback])
        }
    }

    // Only the model's idle session may enter this transition. A busy
    // session is cancelled rather than allowing suspended work to cross epochs.
    func transition(_ resume: Bool, complete: @escaping (Bool) -> Void) {
        queue.async { [self] in
            guard let driver, let context, state.executionSession.isActive, !operationAllowed else {
                complete(false); return
            }
            do { try validateOwner() }
            catch { fail(error.localizedDescription); complete(false); return }
            if resume { setForeground(true) }
            let token = budget(5)
            let done: @convention(block) (Bool, String) -> Void = { [weak self] ok, _ in
                guard let self, self.finish(token), self.state.executionSession.isActive else { return }
                if !ok { self.setForeground(false) }
                complete(ok)
            }
            guard let callback = JSValue(object: done, in: context) else { finish(token); complete(false); return }
            _ = driver.invokeMethod(resume ? "resume" : "pause", withArguments: [callback])
        }
    }

    private var methods: [String] {
        if draft != nil { return ["preview.local"] }
        var methods = ["ui.close", "ui.url", "ui.reloadWidget"] + Self.storageMethods.sorted().map { "storage." + $0 }
        if let manifest = package.readManifest() {
            if manifest.permissions.contains(.network) { methods.append("http.request") }
            if manifest.permissions.contains(.contacts) { methods.append("contacts.selected") }
            if manifest.permissions.contains(.notifications) { methods += ["notifications.status", "notifications.pending", "notifications.schedule", "notifications.cancel"] }
            if manifest.permissions.contains(.photos) { methods += ["photos.authorizationStatus", "photos.items"] }
#if os(iOS)
            if manifest.permissions.contains(.music) { methods += ["music.authorizationStatus", "music.current"] }
            if manifest.permissions.contains(.location) { methods += ["location.authorizationStatus", "location.current", "location.isAuthorizedForWidgetUpdates"] }
            if manifest.permissions.contains(.health), ScriptWidgetRuntimeHealth.isAvailable() { methods += ["health.authorizationStatus", "health.stepCountToday", "health.activeEnergyToday", "health.heartRateLatest", "health.sleepSummary", "health.activitySummary", "health.workouts", "health.dailyStatistics"] }
#endif
            if manifest.permissions.contains(.calendar) {
                methods += ["calendar.authorizationStatus", "calendar.calendars", "calendar.events", "calendar.requestAuthorization"]
                if manifest.permissions.contains(.calendarWrite) { methods += ["calendar.create", "calendar.update", "calendar.delete"] }
            }
            if manifest.permissions.contains(.reminders) {
                methods += ["reminders.authorizationStatus", "reminders.lists", "reminders.items", "reminders.requestAuthorization"]
                if manifest.permissions.contains(.remindersWrite) { methods += ["reminders.create", "reminders.update", "reminders.setCompleted", "reminders.delete"] }
            }
        }
        return methods
    }

    // Revalidate the live owner, manifest and foreground turn before invoking
    // an asynchronous service and again before its response enters the realm.
    // Writes require a native action lease; system prompts use native UI.
    private static let actionMethods: Set<String> = ["calendar.create", "calendar.update", "calendar.delete", "calendar.requestAuthorization", "reminders.create", "reminders.update", "reminders.setCompleted", "reminders.delete", "reminders.requestAuthorization", "notifications.schedule", "notifications.cancel"]
    private func authorizationToken(for method: String) -> String {
        guard methods.contains(method), (try? validateOwner()) != nil else { return "" }
        lock.lock(); defer { lock.unlock() }
        guard foreground, state.executionSession.isActive else { return "" }
        if Self.actionMethods.contains(method) { guard let operation, actionLease.current == operation else { return "" } }
        return operation?.uuidString ?? ""
    }
    private func invoke(_ method: String, argsJSON: String) -> String {
        do {
            try validateOwner()
            guard operationAllowed, foregroundAllowed, methods.contains(method), argsJSON.utf8.count <= 512 * 1024,
                  let data = argsJSON.data(using: .utf8) else { throw bridgeError("[interface:bridge_denied]") }
            let args = try JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)
            let value: Any
            switch method {
            case "ui.close":
                value = true
                onClose()
            case "ui.url":
                guard let args = args as? [String: Any], let path = args["path"] as? String,
                      let params = args["params"] as? [String: Any],
                      let url = ScriptWidgetInterfaceRoute.makeURL(package: package, path: path, params: params) else {
                    throw bridgeError("[interface:invalid_route]")
                }
                value = url.absoluteString
            case "ui.reloadWidget":
                if let lastReload, Date().timeIntervalSince(lastReload) < 15 { value = false }
                else { lastReload = Date(); WidgetCenter.shared.reloadAllTimelines(); value = true }
            default:
                guard method.hasPrefix("storage."), let args = args as? [Any] else { throw bridgeError("[interface:bridge_denied]") }
                value = try storage(String(method.dropFirst("storage.".count)), args: args)
            }
            let result = try json(["ok": true, "value": value])
            guard result.utf8.count <= 512 * 1024 else { throw bridgeError("[interface:payload_limit]") }
            return result
        } catch {
            return (try? json(["ok": false, "error": String(error.localizedDescription.prefix(512))])) ?? #"{"ok":false}"#
        }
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
        guard let context, let storageObject,
              state.isCurrentExecution else { throw bridgeError("[interface:identity_changed]") }
        context.exception = nil
        let value = storageObject.invokeMethod(method, withArguments: args)
        if let exception = context.exception {
            context.exception = nil
            throw bridgeError(exception.toString() ?? "[interface:storage_unavailable]")
        }
        guard let value, !value.isUndefined, !value.isNull, let result = value.toObject() else {
            throw bridgeError("[interface:storage_unavailable]")
        }
        return result
    }

}

@MainActor
private final class NativeInterfaceModel: ObservableObject {
    @Published var frame: NativeInterfaceFrame?
    @Published var failure: String?
    @Published var ready = false
    @Published private(set) var interactive = false
    @Published var notice: String?
    private var engine: NativeInterfaceEngine?
    private var generation = UUID()
    private var busy = false
    private var desiredActive = true
    private var suspended = false
    private var lifecycleBusy = false
    private struct Event { let id: String; let kind: String; let json: String; let sequence: Int? }
    private var nextSequence = 0
    @Published private(set) var completedSequence = 0
    private var waiting: [Event] = []

    func start(package: ScriptWidgetPackage, route: [String: Any], draft: ScriptWidgetInterfaceDraft? = nil, onClose: @escaping () -> Void) {
        stop()
        failure = nil; notice = nil
        guard let bytes = try? JSONSerialization.data(withJSONObject: route),
              let routeJSON = String(data: bytes, encoding: .utf8) else { failure = "Invalid interface route."; return }
        let token = generation
        let next = NativeInterfaceEngine(package: package, draft: draft, publish: { [weak self] frame in
            DispatchQueue.main.async {
                guard let self, self.generation == token, frame.revision > (self.frame?.revision ?? 0) else { return }
                self.frame = frame
            }
        }, report: { [weak self] message in
            DispatchQueue.main.async {
                guard let self, self.generation == token else { return }
                self.stop(); self.failure = message
            }
        }, onClose: { [weak self] in
            DispatchQueue.main.async {
                guard let self, self.generation == token else { return }
                self.stop(); onClose()
            }
        })
        engine = next
        next.start(routeJSON: routeJSON) { [weak self] success in
            DispatchQueue.main.async {
                guard let self, self.generation == token else { return }
                self.ready = success
                self.interactive = success && self.desiredActive
            }
        }
    }

    func stop() {
        generation = UUID(); ready = false; interactive = false; busy = false
        suspended = false; lifecycleBusy = false
        waiting.removeAll(); frame = nil; nextSequence = 0; completedSequence = 0
        engine?.stop(); engine = nil
    }
    /// Keep the frame and view identities mounted during an idle suspension.
    /// Discard an executing realm at the background boundary, not its authority.
    func sceneChanged(active: Bool, package: ScriptWidgetPackage, route: [String: Any], draft: ScriptWidgetInterfaceDraft? = nil, onClose: @escaping () -> Void) {
        desiredActive = active
        if !active {
            interactive = false
            engine?.setForeground(false)
            guard engine != nil else { return }
            if !ready || busy || (lifecycleBusy && suspended) {
                stop(); return
            }
            if !suspended && !lifecycleBusy { changeSuspension(resume: false) }
            return
        }
        if engine == nil {
            if failure == nil { start(package: package, route: route, draft: draft, onClose: onClose) }
            return
        }
        if lifecycleBusy { return }
        if suspended { changeSuspension(resume: true) }
        else { interactive = ready }
    }

    private func changeSuspension(resume: Bool) {
        guard let engine, !lifecycleBusy else { return }
        lifecycleBusy = true
        interactive = false
        let token = generation
        engine.transition(resume) { [weak self] ok in
            DispatchQueue.main.async {
                guard let self, self.generation == token else { return }
                self.lifecycleBusy = false
                if !ok {
                    self.stop()
                    self.failure = "The interface could not safely resume or suspend. Restart to continue."
                    return
                }
                self.suspended = !resume
                if self.desiredActive && self.suspended {
                    self.changeSuspension(resume: true)
                } else if !self.desiredActive && !self.suspended {
                    self.changeSuspension(resume: false)
                } else {
                    self.interactive = self.desiredActive && self.ready
                }
            }
        }
    }

    @discardableResult
    func send(_ node: NativeInterfaceNode, _ kind: String, _ value: Any = NSNull(), input: Bool = false) -> Int? {
        guard interactive, let frame, let id = node.events[kind] else { return nil }
        var payload: [String: Any] = ["revision": frame.revision, "id": id, "kind": kind, "value": value]
        let sequence: Int?
        if input { nextSequence += 1; sequence = nextSequence; payload["inputSequence"] = nextSequence }
        else { sequence = nil }
        guard let bytes = try? JSONSerialization.data(withJSONObject: payload),
              bytes.count <= 64 * 1024, let json = String(data: bytes, encoding: .utf8) else { return nil }
        if kind == "onInput", waiting.last?.kind == kind, waiting.last?.id == id { waiting.removeLast() }
        guard waiting.count < 64 else { notice = "Interface input queue is full. Try again."; return nil }
        waiting.append(Event(id: id, kind: kind, json: json, sequence: sequence))
        pump()
        return sequence
    }
    private func pump() {
        guard !busy, interactive, let engine, !waiting.isEmpty else { return }
        busy = true
        let token = generation, event = waiting.removeFirst()
        engine.dispatch(event.json) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self, self.generation == token else { return }
                if let sequence = event.sequence { self.completedSequence = max(self.completedSequence, sequence) }
                self.busy = false; self.pump()
            }
        }
    }
}

@MainActor
private struct NativeInterfaceControl: View {
    let node: NativeInterfaceNode
    let package: ScriptWidgetPackage
    @ObservedObject var model: NativeInterfaceModel
    @State private var draft: String
    @State private var pendingSequence: Int?
    @FocusState private var focused: Bool
    private var inputToken: String? { node.events["onInput"] ?? node.events["onChange"] }

    init(node: NativeInterfaceNode, package: ScriptWidgetPackage, model: NativeInterfaceModel) {
        self.node = node; self.package = package; self.model = model
        _draft = State(initialValue: node.string("value"))
    }

    var body: some View {
        let style = ScriptWidgetRuntimeElement(tagString: node.tag, props: node.nativeStyleProps, children: nil)
        let context = ScriptWidgetElementContext(runtime: nil, debugMode: false, scriptName: package.name, scriptParameter: "", package: package)
        content
            .disabled(!model.interactive || node.props["disabled"] as? Bool == true)
            .accessibilityLabel(node.string("accessibilityLabel").isEmpty ? node.text : node.string("accessibilityLabel"))
            .modifier(ScriptWidgetAttributeFontModifier(style))
            .modifier(ScriptWidgetAttributeForegroundModifier(style))
            .modifier(ScriptWidgetAttributePaddingModifier(style))
            .modifier(ScriptWidgetAttributeFrameModifier(style))
            .modifier(ScriptWidgetAttributeBackgroundModifier(style, context))
            .modifier(ScriptWidgetAttributeCornerRadiusModifier(style))
            .modifier(ScriptWidgetAttributeOpacityModifier(style))
            .onChange(of: inputToken) { _ in
                // The native view can outlive its JS handler. A revoked
                // token cannot retain a draft or an acknowledgement lock.
                pendingSequence = nil
                draft = node.string("value")
            }
            .onChange(of: model.frame?.revision) { _ in
                if let pendingSequence {
                    if let ack = model.frame?.inputAckSequence, ack >= pendingSequence,
                       let id = model.frame?.inputAckID, id == inputToken {
                        self.pendingSequence = nil
                        draft = node.string("value")
                    }
                } else if !focused { draft = node.string("value") }
            }
            .onChange(of: model.completedSequence) { sequence in
                if let pendingSequence, sequence >= pendingSequence {
                    self.pendingSequence = nil
                    if !focused || ((model.frame?.inputAckSequence ?? 0) >= pendingSequence &&
                        model.frame?.inputAckID != nil && model.frame?.inputAckID == inputToken) { draft = node.string("value") }
                }
            }
            .onChange(of: focused) { active in
                if !active, pendingSequence == nil { draft = node.string("value") }
            }
    }

    private func children() -> some View {
        ForEach(node.children) { child in NativeInterfaceControl(node: child, package: package, model: model) }
    }
    private func meterColor(_ key: String, fallback: Color) -> Color {
        let text = node.string(key)
        guard text.count == 7, text.hasPrefix("#"), let rgb = UInt32(text.dropFirst(), radix: 16) else { return fallback }
        return Color(red: Double((rgb >> 16) & 255) / 255, green: Double((rgb >> 8) & 255) / 255, blue: Double(rgb & 255) / 255)
    }

    private var modalBody: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(node.string("title")).font(.headline)
                Spacer()
                if node.events["onChange"] != nil {
                    Button("Close") { model.send(node, "onChange", false) }
                }
            }
            ScrollView { VStack(alignment: .leading, spacing: 8) { children() }.frame(maxWidth: .infinity, alignment: .leading) }
        }.padding()
    }

    @ViewBuilder private var content: some View {
        switch node.tag {
        case "vstack", "form": VStack(alignment: .leading, spacing: CGFloat(node.number("spacing", 0, min: 0, max: 128))) { children() }
        case "hstack": HStack(spacing: CGFloat(node.number("spacing", 0, min: 0, max: 128))) { children() }
        case "zstack": ZStack { children() }
        case "scrollview", "list": ScrollView { LazyVStack(alignment: .leading) { children() } }
        case "#text": Text(node.text)
        case "text": Text(node.text)
        case "label": Label(node.text, systemImage: node.string("systemName").isEmpty ? "info.circle" : node.string("systemName"))
        case "section": VStack(alignment: .leading, spacing: 8) {
            if !node.string("title").isEmpty { Text(node.string("title")).font(.headline) }
            children()
        }
        case "grid":
            let count = Int(node.number("columns", 2, min: 1, max: 8))
            let spacing = CGFloat(node.number("spacing", 8, min: 0, max: 64))
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: spacing), count: count), spacing: spacing) { children() }
        case "date":
            if let date = ISO8601DateFormatter().date(from: node.string("value")) { Text(date, style: .date) }
            else { Text(node.text) }
        case "datepicker", "timepicker":
            let formatter = ISO8601DateFormatter()
            if let date = formatter.date(from: node.string("value")) {
                DatePicker(node.string("title"), selection: Binding(get: { date }, set: {
                    model.send(node, "onChange", formatter.string(from: $0), input: true)
                }), displayedComponents: node.tag == "timepicker" ? .hourAndMinute : .date)
            } else { Text("Invalid date picker value").font(.caption).foregroundStyle(.secondary) }
        case "button":
            Button { model.send(node, "onClick") } label: { HStack { children() } }
                .buttonStyle(.bordered)
        case "textfield":
            TextField(node.string("placeholder"), text: Binding(get: { draft }, set: { value in
                draft = value
                if let sequence = model.send(node, node.events["onInput"] == nil ? "onChange" : "onInput", value, input: true) { pendingSequence = sequence }
            })).textFieldStyle(.roundedBorder).focused($focused)
                .onSubmit { model.send(node, "onSubmit", draft) }
        case "textarea":
            TextEditor(text: Binding(get: { draft }, set: { value in
                draft = value
                if let sequence = model.send(node, node.events["onInput"] == nil ? "onChange" : "onInput", value, input: true) { pendingSequence = sequence }
            })).focused($focused).frame(minHeight: 90)
        case "toggle", "checkbox":
            Toggle(node.text, isOn: Binding(get: { node.props["checked"] as? Bool ?? node.props["value"] as? Bool ?? false },
                set: { model.send(node, node.events["onChange"] == nil ? "onInput" : "onChange", $0) }))
        case "slider":
            let low = node.number("min", 0, min: -1e9, max: 1e9 - 1)
            let high = node.number("max", 100, min: low + 0.00001, max: 1e9)
            Slider(value: Binding(get: { node.number("value", low, min: low, max: high) },
                set: { model.send(node, node.events["onInput"] == nil ? "onChange" : "onInput", $0) }), in: low...high)
        case "select":
            let choices = node.children.filter { $0.tag == "option" }
            let canSelect = node.events["onChange"] != nil
            let selection = Binding(get: { node.string("value") }, set: { value in
                guard canSelect, choices.contains(where: { $0.string("value") == value && $0.props["disabled"] as? Bool != true }) else { return }
                model.send(node, "onChange", value)
            })
            if node.string("presentation") == "tabs" {
                Picker(node.string("accessibilityLabel"), selection: selection) {
                    ForEach(choices) { option in Text(option.text).tag(option.string("value")).disabled(option.props["disabled"] as? Bool == true) }
                }.pickerStyle(.segmented).disabled(!canSelect)
            } else if node.string("presentation") == "sidebar" {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(choices) { option in
                        Button { selection.wrappedValue = option.string("value") } label: {
                            Label(option.text, systemImage: option.string("value") == selection.wrappedValue ? "checkmark.circle.fill" : "circle")
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }.buttonStyle(.plain).disabled(!canSelect || option.props["disabled"] as? Bool == true)
                    }
                }.frame(minWidth: 100, idealWidth: 160, maxWidth: 220)
            } else {
                Picker(node.string("accessibilityLabel"), selection: selection) {
                    ForEach(choices) { option in Text(option.text).tag(option.string("value")).disabled(option.props["disabled"] as? Bool == true) }
                }.disabled(!canSelect)
            }
        case "dialog":
            // The root presents this content in a centered, isolated native
            // panel; never attach a second sheet to its original parent.
            modalBody
        case "sheet":
            Color.clear.frame(width: 0, height: 0)
                .sheet(isPresented: Binding(get: { true }, set: { presented in
                    if !presented { model.send(node, "onChange", false) }
                })) {
                    modalBody
#if os(iOS)
                        .presentationDetents([.medium, .large])
#endif
#if os(macOS)
                        .frame(minWidth: 360, idealWidth: 520, minHeight: 240, idealHeight: 480)
#endif
                        .interactiveDismissDisabled(true)
                }
        case "divider": Divider()
        case "spacer": Spacer(minLength: 0)
        case "image":
            NativeInterfacePackageImage(root: package.path, source: node.string("src"),
                label: node.string("accessibilityLabel"), fill: node.string("fit") == "cover",
                width: node.props["width"] == nil ? nil : CGFloat(node.number("width", 240, min: 1, max: 480)),
                height: node.props["height"] == nil ? nil : CGFloat(node.number("height", 160, min: 1, max: 320)))
        case "icon": Image(systemName: node.string("systemName").isEmpty ? "questionmark.circle" : node.string("systemName"))
        case "chartplot":
            NativeInterfaceChart(node: node, package: package)
        case "progress":
            let value = node.number("value", 0, min: 0, max: 1)
            if node.string("presentation") == "ring" {
                let diameter = CGFloat(node.number("diameter", 72, min: 24, max: 320))
                let thickness = CGFloat(node.number("thickness", 8, min: 1, max: Double(diameter) / 2))
                ZStack {
                    Circle().stroke(meterColor("trackColor", fallback: Color.secondary.opacity(0.25)), lineWidth: thickness)
                    Circle().trim(from: 0, to: CGFloat(value))
                        .stroke(meterColor("color", fallback: .accentColor), style: StrokeStyle(lineWidth: thickness, lineCap: .butt))
                        .rotationEffect(.degrees(-90))
                }.padding(thickness / 2).frame(width: diameter, height: diameter)
                    .accessibilityValue(Text("\(Int((value * 100).rounded()))%"))
            } else {
                ProgressView(value: value).tint(meterColor("color", fallback: .accentColor))
            }
        default: Text("Unsupported interface component: \(node.tag)").font(.caption).foregroundStyle(.secondary)
        }
    }
}

private struct NativeInterfaceChart: View {
    let node: NativeInterfaceNode
    let package: ScriptWidgetPackage
    private struct Point: Identifiable {
        let label: String
        let value: Double
        var id: String { label }
    }
    @ViewBuilder var body: some View {
        let points = (node.props["data"] as? [[String: Any]] ?? []).compactMap { row -> Point? in
            guard let label = row["label"] as? String, let number = row["value"] as? NSNumber else { return nil }
            return Point(label: label, value: number.doubleValue)
        }
        if node.string("type") == "pie" {
            if #available(iOS 17.0, macOS 14.0, *) {
                Chart(points) { point in
                    SectorMark(angle: .value("Value", point.value))
                        .foregroundStyle(by: .value("Label", point.label))
                }.frame(height: 240)
            } else {
                VStack(alignment: .leading) { ForEach(points) { point in Text("\(point.label): \(point.value)") } }
            }
        } else if let data = try? JSONSerialization.data(withJSONObject: node.props["data"] ?? []),
                  let text = String(data: data, encoding: .utf8) {
            let element = ScriptWidgetRuntimeElement(tagString: "chart", props: ["type": node.string("type"), "data": text], children: nil)
            let context = ScriptWidgetElementContext(runtime: nil, debugMode: false, scriptName: package.name, scriptParameter: "", package: package)
            ScriptWidgetElementTagChart.buildView(element, context).frame(height: 240)
        }
    }
}

private struct NativeInterfacePackageImage: View {
    let root: URL
    let source: String
    let label: String
    let fill: Bool
    let width: CGFloat?
    let height: CGFloat?
    @State private var image: CGImage?
    @State private var finished = false
    var body: some View {
        Group {
            if let image {
                Image(decorative: image, scale: 1).resizable()
                    .aspectRatio(contentMode: fill && width != nil && height != nil ? .fill : .fit)
            } else if finished {
                Text("Image unavailable").font(.caption).foregroundStyle(.secondary)
            } else {
                ProgressView().accessibilityLabel("Loading image")
            }
        }.frame(width: width, height: height).clipped()
            .frame(maxWidth: 480, maxHeight: 320)
            .accessibilityLabel(label).task(id: root.appendingPathComponent(source)) {
            image = nil
            finished = false
            let root = root, source = source
            let decoded = await Task.detached(priority: .utility) { () -> CGImage? in
                guard source.utf8.count <= 1024,
                      !source.split(separator: "/", omittingEmptySubsequences: false).contains(where: {
                          $0.isEmpty || $0.hasPrefix(".") || ["__build", "__compiled"].contains($0.lowercased())
                      }), ["png", "jpg", "jpeg"].contains((source as NSString).pathExtension.lowercased()),
                      let bytes = ScriptWidgetPackageFiles.read(root: root, relative: source, maximumBytes: 2 * 1024 * 1024),
                      let decoder = CGImageSourceCreateWithData(bytes as CFData, nil),
                      CGImageSourceGetCount(decoder) == 1,
                      let type = CGImageSourceGetType(decoder) as String?, ["public.png", "public.jpeg"].contains(type),
                      let properties = CGImageSourceCopyPropertiesAtIndex(decoder, 0, nil) as? [CFString: Any],
                      let width = properties[kCGImagePropertyPixelWidth] as? Int,
                      let height = properties[kCGImagePropertyPixelHeight] as? Int,
                      (1...4096).contains(width), (1...4096).contains(height) else { return nil }
                return CGImageSourceCreateThumbnailAtIndex(decoder, 0, [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceThumbnailMaxPixelSize: 1024,
                    kCGImageSourceCreateThumbnailWithTransform: true
                ] as CFDictionary)
            }.value
            if !Task.isCancelled { image = decoded; finished = true }
        }
    }
}

@MainActor
struct ScriptWidgetInterfaceView: View {
    let package: ScriptWidgetPackage
    var route: [String: Any] = ["path": "/", "params": [:]]
    var onClose: (() -> Void)? = nil
    var draft: ScriptWidgetInterfaceDraft? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model = NativeInterfaceModel()
    @State private var showingAccess = false
    @State private var showingPackageAccess = false
    private var calendarDeclared: Bool { package.readManifest()?.permissions.contains(.calendar) == true }
    private var remindersDeclared: Bool { package.readManifest()?.permissions.contains(.reminders) == true }
    private var photosDeclared: Bool { package.readManifest()?.permissions.contains(.photos) == true }
    private var musicDeclared: Bool { package.readManifest()?.permissions.contains(.music) == true }
    private var hasDataAccess: Bool { calendarDeclared || remindersDeclared || photosDeclared || musicDeclared }
    private var hasAccessControls: Bool { draft == nil && (hasDataAccess || ScriptWidgetSystemAccessView.supports(package)) }
    private var managingAccess: Bool { showingAccess || showingPackageAccess }

    private var activeDialog: (node: NativeInterfaceNode, enabled: Bool)? {
        guard model.ready, model.failure == nil, let frame = model.frame else { return nil }
        return NativeInterfaceNode.dialog(in: frame.nodes)
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            VStack(spacing: 0) {
                if draft != nil { HStack { Text("Isolated draft preview — simulated data and temporary storage").font(.caption); Spacer(); Button("Close", action: close) }.padding(8) }
                if hasAccessControls && activeDialog == nil {
                    HStack {
                        Spacer()
                        if hasDataAccess {
                            Button { model.stop(); showingAccess = true } label: { Label("Data Access", systemImage: "lock.shield") }
                        }
                        if ScriptWidgetSystemAccessView.supports(package) {
                            Button { model.stop(); showingPackageAccess = true } label: { Label("Widget Access", systemImage: "gearshape") }
                        }
                    }.padding(8).buttonStyle(.bordered)
                }
            Group {
                if let failure = model.failure {
                    VStack(spacing: 12) {
                        Text("Couldn’t Open Interface").font(.headline)
                        Text(failure).font(.caption).multilineTextAlignment(.center)
                        Button("Restart", action: load)
                    }.padding().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let frame = model.frame, model.ready {
                    if let dialog = activeDialog {
                        // Mount only the modal subtree: no background text
                        // fields, focus targets, or accessibility actions.
                        ZStack {
                            Color.primary.opacity(0.12).ignoresSafeArea()
                            NativeInterfaceControl(node: dialog.node, package: draft == nil ? package : ScriptWidgetPackage.unavailable(), model: model)
                                .disabled(!dialog.enabled)
                                .frame(maxWidth: 520, maxHeight: 480)
                                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
                                .padding(24)
                                .accessibilityAddTraits(.isModal)
                        }.frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        VStack {
                            ForEach(frame.nodes) { node in NativeInterfaceControl(node: node, package: draft == nil ? package : ScriptWidgetPackage.unavailable(), model: model) }
                            if let notice = model.notice { Text(notice).font(.caption) }
                        }.frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                } else {
                    ProgressView("Opening interface…").frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            }
#if os(iOS)
            Button { close() } label: {
                Image(systemName: "chevron.backward").font(.body.weight(.semibold))
                    .padding(12).background(.regularMaterial, in: Circle())
            }.accessibilityLabel("Back to Widgets").padding(12)
#endif
        }
        .sheet(isPresented: $showingAccess, onDismiss: resumeAfterAccess) {
            NavigationStack {
                Form {
                    if calendarDeclared { Section("Calendar") { CalendarAccessSettingsView() } }
                    if remindersDeclared { Section("Reminders") { RemindersAccessSettingsView() } }
                    if photosDeclared { Section("Photos") { PhotosAccessSettingsView() } }
                    if musicDeclared { Section("Music") { ScriptWidgetMusicAccessSettingsView() } }
                }.navigationTitle("Data Access")
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showingAccess = false } } }
            }
#if os(macOS)
            .frame(minWidth: 520, minHeight: 420)
#endif
        }
        .sheet(isPresented: $showingPackageAccess, onDismiss: resumeAfterAccess) {
            ScriptWidgetSystemAccessView(package: package)
        }
        .task { model.sceneChanged(active: scenePhase == .active && !managingAccess, package: package, route: route, draft: draft, onClose: close) }
        .onChange(of: scenePhase) { phase in
            model.sceneChanged(active: phase == .active && !managingAccess, package: package, route: route, draft: draft, onClose: close)
        }
        .onDisappear { model.stop() }
    }

    private func resumeAfterAccess() {
        guard !managingAccess else { return }
        model.sceneChanged(active: scenePhase == .active, package: package, route: route, draft: draft, onClose: close)
    }

    private func close() {
        model.stop()
        if let onClose { onClose() } else { dismiss() }
    }
    @MainActor private func load() {
        guard scenePhase == .active else { return }
        model.start(package: package, route: route, draft: draft, onClose: close)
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
