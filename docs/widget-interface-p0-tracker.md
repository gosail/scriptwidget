# PR #1 — native JSX migration checklist

Direction changed after f85fb0a. Prior WebView feature/host milestones are superseded. Source-level implementation is not native acceptance.

| Priority | Work | Current status |
|---|---|---|
| P0 | Remove embedded WebView, HTML components and web-message API | Implemented in session/renderer; adapter deleted |
| P0 | Engine-neutral persistent session and generated native core | Implemented; direct evaluator tests passed; engine integration pending |
| P0 | Native per-start/action execution budget, guarded persistent context, cancellation and recovery | Pending |
| P0 | Apple JavaScriptCore + SwiftUI interface adapter; reuse existing APIs/components | Pending |
| P0 | Android existing JS runtime + Compose interface adapter | Pending |
| P0 | Windows existing JS runtime + native WinUI interface adapter | Pending |
| P0 | Linux existing runtime/native UI adapter | Pending; inspect implementation |
| P0 | Remove transitional native WebView launch paths, generated HTML and PR-only dependencies | Pending until replacement paths validated; release blocker |
| P0 | Unified typed native component tree, stable keys, event tokens, input state and native UI-thread separation | Shared session exists; native adapters pending |
| P0 | Owner identity, revocation, permission enforcement, package snapshots and data isolation | Partial; native persistent enforcement pending |
| P0 | Existing storage/file/network/calendar/reminders/device/system services, shared Widget storage/refresh | Partial; native integration pending |
| P0 | Manifest/editor enable/disable, routing params/instance, import/export/Gallery/update | Partial; all-platform verification pending |
| P0 | Preserve existing widget render, links, buttons, toggle, actionID and background separation | Regression acceptance pending |
| P1 | Native image/icon/label/date/grid/chart/gauge/progress/ring and common style properties | Reuse existing native components; interactive adapter pending |
| P1 | Native navigation, scroll/list, editable inputs, forms, validation, picker, dialog/share, accessibility | Pending |
| P1 | Native input/IME, keyboard, resize, focus, accessibility, theme and lifecycle | Pending |
| P1 | Editor creation/templates, preview selector, code error recovery, disable/restore | Partial |
| P1 | Compilation/resource/cache budgets, startup and memory measurement | Partial; native performance pending |
| P0 | Generated core consistency, complete Node/Babel/TS/browser suite | Direct tests only; full CI pending |
| P0 | Native builds and devices, malicious scripts and owner isolation tests | Pending |
| P1 | API catalog, AI skills, examples (counter/todo/calendar), documentation | Pending |

The current native WebView-backed app.jsx launchers are temporary migration code, not accepted deliverables. No embedded webpage or new WebView work is in scope. Browser-only preview and unrelated existing editor technology are retained.
