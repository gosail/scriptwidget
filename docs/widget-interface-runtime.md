# Widget interface runtime — PR 1 (work in progress)

## Product contract

Keep the Widgets library, existing editor, previews and existing main.jsx behavior. The only optional interface entry is root-level app.jsx. Other HTML, CSS and JS are resources, never alternative entry points. Creating/enabling the entry in Studio will update widget.json automatically. Mere presence of an old app.jsx must not opt a package in.

Proposed additive manifest: `"interface": {"entry":"app.jsx","presentation":"auto"}`. Schema, Swift reader/validator, shared JS validator and checked-in Android preparation bundle now accept the optional field. Older released clients may reject it. Native interface execution remains unavailable until host adapters are implemented; normal widget rendering remains separate. Windows/Linux generated bundles must be built and verified.

Default tap: dispatch the existing explicit hit target first (button, toggle, link or action); otherwise route to the installed owner's interface if enabled; otherwise preserve legacy behavior. Use host-owned installation identity, not a display name or a caller-provided manifest ID. Revalidate installation, version, permission and enabled entry on receipt. Never treat a URL as authorization. No route launch from background rendering.

## Initial implementation

- `Web/preview-engine/src/interface/contract.js`: pure opt-in validation, bounded scalar launch params, URL encoding/decoding and explicit-action-first routing decision.
- `Web/preview-engine/test/interfaceContract.test.js`: contract tests.
- `Web/preview-engine/src/interface/session.js`: persistent JSX callback registry, data-only render snapshots, revision-scoped event dispatch, lifecycle callbacks, and a host-selected bridge method allowlist. The session is an adapter, not a sandbox; the host must enforce isolation and authority.
- `Web/preview-engine/test/interfaceSession.test.js`: state, stale events, lifecycle, denied methods, malformed payloads and close-during-request tests.
- `Web/preview-engine/src/interface/renderer.js`: initial DOM adapter for basic stacks, text, inputs, buttons, selects and sliders; data-only text rendering and revision-bound events. WebView requires an explicitly supplied isolated platform adapter, and does not fall back to raw HTML injection.
- `Web/preview-engine/test/interfaceRenderer.test.js`: mock DOM tests for input events, stale snapshots, unsupported elements and WebView resource cleanup.
- `Web/preview-engine/src/interface/prepare.js`: experimental preflight checks explicit opt-in and the existing manifest before compiling only app.jsx through the shared compiler.
- `Web/preview-engine/src/interface/launch.js`: same-realm startup, first-render requirement and failed-launch cleanup.
- `Web/preview-engine/test/interfaceLaunch.test.js`: real bundled-Babel integration tests (not yet run in a checkout), plus `test/fixtures/interface/app.jsx`.
- Experimental browser compiler Worker, sandbox frame and client `openInterface` path: a separate persistent worker, startup/action deadlines, heartbeat and close cleanup. No native methods or personal data. Existing widget execution remains separate. Studio UI and WebView mounting are not yet wired.
- Native interface launch and permission adapters remain unavailable. The optional manifest field is recognized without starting an interface from a background widget.

## PR scope / acceptance (unchecked until verified)

- [ ] Add coordinated manifest schema, typed declarations, strict validators, package import/export and editor auto-configuration.
- [ ] Persistent app.jsx execution with existing JSX conventions, responsive DOM renderer, state/events and lifecycle.
- [ ] Optional webview component for inline HTML/local resources; isolated content, restricted navigation and no implicit native privilege.
- [ ] Typed, allowlisted asynchronous bridge to existing storage/file/network capabilities; owner-scoped grants and revocation, no arbitrary native invocation.
- [ ] Default taps and explicit route parameters; preserve links, actionID, onClick, toggle and legacy package behavior; respect WidgetKit size constraints.
- [ ] iOS/iPadOS WKWebView fullscreen with host-controlled recovery/exit; macOS WKWebView resizable window and optional fullscreen.
- [ ] Android WebView, Windows WebView2; Linux GPUI-compatible WebView integration (evaluate WebKitGTK or isolated window and dependency/Wayland support).
- [ ] Web Studio sandboxed preview with simulated APIs only.
- [ ] Runtime errors, process termination, orientation, dark mode, accessibility, desktop resize and secure close; lazy WebView creation outside widget extensions.
- [ ] Existing package compatibility, UI/route regression, cross-owner and malicious content tests, build and real-device acceptance per platform.
- [ ] Docs, API catalog, platform matrix, AI Skills and a shared example package; benchmark size, cold launch and memory.
- [ ] No SQLite, calendar expansion, full Git/SSH or unrelated redesign in this PR.

Mobile default: content fills the available host window (not forced removal of OS safe areas). Desktop default: resizable window; user may request fullscreen. No mandatory close chrome, but host-controlled exit must remain accessible. Public distribution must separately review platform policy and native-API permission requirements.

## P0 remediation

- Incremental DOM reconciliation preserves same-key/same-type controls and unchanged WebViews. Stable event tokens are valid only while their mounted identity survives; queued events targeting removed nodes are rejected. Pause invalidates outstanding bridge results. Host authorization, native adapters, real browser input/composition behavior and full lifecycle acceptance remain pending.

- Browser client buffers up to 64 ordered actions instead of silently rejecting every input while busy. Normal close sends a cooperative close request before a 350 ms hard termination; error exits remain immediate. Renderer failures close partially mounted WebViews. Real browser and native integration are not yet verified.

- P0 package changes: strict optional `interface` field, canonical root app.jsx, coordinated Swift/shared JS/Android asset, Web Studio file creation/deletion opt-in, HTML/CSS archive text handling. Native builds, Gallery and full archive tests not yet run.

- Web Studio now selects the interactive JSX preview when editing enabled app.jsx, retains the original widget preview for other files, and offers an app.jsx shortcut in New File. Pending launches can be aborted on switching files/projects. Browser WebView content remains explicitly unavailable pending a safe child sandbox. TypeScript/browser build not yet verified.

- Fixed actual bundled Babel JSX factory compatibility (ScriptWidget.createElement, variadic children and Fragment). Verified the repository's 2.8 MB Babel 7.17.6 bundle from its Git blob with real JSX transformation, persistent counter callbacks, function components, fragments and startup failure. Full Node runner and browser builds remain outstanding.

- P0-13: compile only canonical package-local shared JS/JSX modules under bounded import budgets; app/widget entries cannot import themselves. The preview Worker reuses classic synchronous script loading, with per-session import de-duplication. Real Babel import compilation and dispatch tested; actual browser importScripts integration pending.

- Added a generated app-only offline native host page, package-local embedded WebView adapter and inbound WebView message events. The adapter requires a native navigation delegate denying remote navigation and popups; it is not enabled in public Web Studio. Generated source syntax validated; native hosting and browser security tests remain pending.

- Apple app targets now include the offline host page and a dedicated nonpersistent WKWebView view. An opted-in widget row opens a full-screen view on iOS/iPadOS or a resizable window on macOS; existing widgets retain the editor destination. Context-menu editing and host-controlled exit remain available. Native navigation rejects external destinations; the package is validated and loaded under resource limits. No system API bridge is granted. Xcode compilation and actual WKWebView behavior still require verification; desktop system-widget deep link routing is not connected yet.

- Apple WidgetKit roots now emit an opt-in default interface URL only when a native-managed owner UUID exists, preserving root linkurl and existing Link/Button/Toggle hit targets. iOS routes wait for the app library to become ready; macOS resolves a matching installed owner before opening. Legacy installations without native owner bindings keep their old behavior. Native route decoding validates host, parameters and installation ownership; no native capability is granted by URL alone. Actual WidgetKit click priority, cold launch and macOS behavior require device verification.
