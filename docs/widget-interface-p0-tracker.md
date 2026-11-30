# PR #1 — native JSX migration checklist

Direction changed after f85fb0a. Prior WebView feature/host milestones are superseded. Source-level implementation is not native acceptance.

| Priority | Work | Current status |
|---|---|---|
| P0 | Remove embedded WebView, HTML components and web-message API | Implemented in session/renderer; adapter deleted |
| P0 | Engine-neutral persistent session and generated native core | Implemented; direct evaluator tests passed; engine integration pending |
| P0 | Native per-start/action execution budget, guarded persistent context, cancellation and recovery | Apple source implemented; native tests/build pending; other platforms pending |
| P0 | Apple JavaScriptCore + SwiftUI interface adapter; reuse existing APIs/components | Native source connected, Xcode targets bundle interface-core.js; storage and ui subset only; no Apple build/device acceptance |
| P0 | Android existing JS runtime + Compose interface adapter | Pending |
| P0 | Windows existing JS runtime + native WinUI interface adapter | Pending |
| P0 | Linux existing runtime/native UI adapter | Pending; inspect implementation |
| P0 | Remove transitional native WebView launch paths, generated HTML and PR-only dependencies | Source migration and transitional HTML cleanup implemented; native build/device and dependency acceptance pending |
| P0 | Unified typed native component tree, stable keys, event tokens, input state and native UI-thread separation | Apple JSON frame decoder, queue, input acknowledgments connected; direct Foundation decoder checks pass; SwiftUI device verification pending |
| P0 | Owner identity, revocation, permission enforcement, package snapshots and data isolation | Partial; native persistent enforcement pending |
| P0 | Existing storage/file/network/calendar/reminders/device/system services, shared Widget storage/refresh | Partial; native integration pending |
| P0 | Manifest/editor enable/disable, routing params/instance, import/export/Gallery/update | Partial; all-platform verification pending |
| P0 | Preserve existing widget render, links, buttons, toggle, actionID and background separation | Regression acceptance pending |
| P1 | Native image/icon/label/date/grid/chart/gauge/progress/ring and common style properties | Apple basic icon/progress and reused bounded Widget style modifiers; remaining components/platforms pending |
| P1 | Native navigation, scroll/list, editable inputs, forms, validation, picker, dialog/share, accessibility | Pending |
| P1 | Native input/IME, keyboard, resize, focus, accessibility, theme and lifecycle | Pending |
| P1 | Editor creation/templates, preview selector, code error recovery, disable/restore | Partial |
| P1 | Compilation/resource/cache budgets, startup and memory measurement | Partial; native performance pending |
| P0 | Generated core consistency, complete Node/Babel/TS/browser suite | Direct tests only; full CI pending |
| P0 | Native builds and devices, malicious scripts and owner isolation tests | Pending |
| P1 | API catalog, AI skills, examples (counter/todo/calendar), documentation | Pending |

Native app.jsx launch paths now use native adapters at source level. The transitional HTML host and generator have been removed; native builds and device acceptance remain pending. Browser-only preview and unrelated existing editor technology are retained.

## Apple migration validation

NativeInterfaceEngine uses a captured managed execution snapshot, the existing guarded Babel compiler/cache and execution callback queue, a JSON-only native driver, per-start/action budgets, and the storage/ui subset. The SwiftUI host includes basic native layouts and controls. Backgrounding closes the realm and foregrounding restarts it; full pause/resume state preservation and native service integration are not accepted yet. Apple Xcode project resources now point to interface-core.js instead of interface-host.html. The transitional HTML and its generator are removed from the source tree; Android and Windows native builds remain unverified.

Canonical interface-core.js generation matched byte-for-byte in a direct evaluator. Four native-driver/session adapter tests and twelve shared-session tests passed. The Foundation-only native frame decoder was also run in Linux Swift (key identity, input acknowledgement, duplicate key and web-tag rejection). Xcode, JSContext execution, SwiftUI, platform builds, full browser/Node suite and device testing have not run.
