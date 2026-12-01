# Native JSX interface runtime — PR #1

## Product direction

Use a single Widgets library and optional root-level app.jsx. main.jsx remains the existing Widget entry. app.jsx is an interactive, persistent native JSX interface. No developer-facing WebView, embedded HTML/iframe, arbitrary page JavaScript, remote website loading, or WebView messaging. Existing unrelated editor WebViews and Web Studio's browser renderer remain outside this migration.

The final native app.jsx execution and presentation must not depend on WKWebView, Android WebView, WebView2, WebKitGTK, DOM, iframe, browser Worker or generated interface-host.html. Do not merge or release until all native launch paths are migrated, or unsupported platforms explicitly fail closed. Do not add new functionality to the transitional browser-backed native hosts.

## Code already retained

- Manifest opt-in, installation-owner routes, explicit action priority, browser preview, shared storage semantics, payload limits, stable event identities, bounded dispatch and cancellation.
- Shared engine-neutral beginInterface() and generated interface-core.js: a persistent session handle and readiness promise, with host-owned evaluator, native renderer, invocation and lifecycle adapter. No browser dependency. The browser launchInterface() wrapper remains compatible.
- JSX-only contract and renderer reject embedded page tags and remove web-message callbacks. packageWebView.js has been deleted.
- Native launch paths are connected at source level. The obsolete transitional HTML host and its generator are removed; platform acceptance still requires native builds and device tests.

## Native implementation contract

1. Reuse each platform's existing guarded JS engine, package snapshots, Babel/compiler cache, module loader, installation identity and permission APIs. Do not run arbitrary script on the UI thread. Do not add a second unguarded JavaScript execution path.
2. Separate persistent interface lifetime from the existing one-shot widget execution. Give each startup/action a bounded execution budget, use serialized execution, cancel on owner or permission changes, dispose callbacks and tasks on close. Do not retain a finished widget execution session.
3. Use engine-neutral data-only tree snapshots and stable event tokens. Keep JS function references in the engine; never send JSValue or equivalent engine handles to the UI thread. Native views dispatch typed events with revision and token.
4. Reuse existing widget layout, text, image, icon, chart, style and accessibility components where compatible. Extend native controls for editing, selection, forms, scroll, navigation, dialogs, and keyboard/IME. Preserve old WidgetKit/action behavior.
5. Integrate existing native services under real-time owner/permission checks. Reuse data namespaces and Widget refresh policies. No new generic native method invocation or bypass of permissions.

## Platform migration

- Apple: reuse ScriptWidgetCompiler, ScriptWidgetRuntime base API installation, execution snapshot/guard and SwiftUI component implementations. Introduce persistent interface execution and a separate interactive SwiftUI renderer adapter. Existing widget runtime finishes execution after the first render and cannot be reused unchanged.
- Android: reuse existing JS runtime and Compose components, bind native events and lifecycle, remove InterfaceScreen WebView path.
- Windows: reuse existing runtime and WinUI components; replace the WebView2 InterfaceWindow presentation with native controls. Remove PR-added WebView2 host assets/dependency if unused elsewhere.
- Linux: inspect existing engine and native UI architecture; implement native interface adapter without a browser container. No new WebKitGTK dependency.
- Web Studio: keep isolated browser-only JSX preview; no device permission grants. Match the native component/event/API contract, clearly label simulated capabilities.

## Acceptance

See [native migration checklist](widget-interface-p0-tracker.md). Build and verify the standalone core with `npm run build:interface-core` / `npm run check:interface-core`. The obsolete transitional HTML host, generator and build check have been removed. The browser-only integration tests remain in place. Do not delete unrelated pre-existing editor web technology.

Keep PR draft until native renderer/engine integration, package lifecycle, security, original Widget regression, real-browser preview and native build/device tests pass.

## Apple migration checkpoint

Apple app.jsx launch now uses the source-level NativeInterfaceEngine and SwiftUI control adapter in ScriptWidgetInterfaceView.swift. The app target bundles interface-core.js; the old WKWebView implementation and Apple HTML resource references are removed. The native driver provides JSON-only frames/events and per-turn execution permission. Current native service support is intentionally restricted to the existing storage API, local file snapshot, and ui route/close/reload operations. Other existing system APIs require persistent-lifetime integration. Backgrounding cancels the realm, foregrounding rebuilds it; state-preserving suspend/resume is pending. No Xcode build or actual Apple engine/device acceptance has been performed. Android, Windows and Linux have source-level native UI integrations; full builds and device acceptance remain pending.

## Interface meter components

`<gauge value={0.6} style="linear" current="60" min="0" max="100" />` and `<ring value={0.68} frame="72" thickness="10" color="#22c55e" trackColor="#e2e8f0" />` use the existing Widget 0–1 fraction convention; gauge min/max are labels, not numeric bounds. The shared session validates values, dimensions and six-digit hex colors and lowers to a portable progress presentation. Apple, Android and Windows have source-level circular renderers; Linux and browser currently fall back to linear progress. Original Widget components are unchanged. Native builds are required before marking support verified.

## Native Interface weather

Windows and Linux native hosts expose `$weather.isAvailable()` and `await $weather.forecast({latitude, longitude, hours: 24})` when an installed package declares `weather`, `network`, the `api.met.no` network domain and minimum runtime version 1.6 or later. The existing Widget weather implementation supplies the same result fields and attribution. Interface calls share session query/network budgets and recheck owner liveness before cache publication or result delivery. Isolated previews do not receive the weather capability, and no device location is read. Other native hosts currently do not grant this interface method. Native build verification remains outstanding.
