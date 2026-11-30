using System.Text;
using System.Text.Json.Nodes;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using ScriptWidget.Core;
using ScriptWidget.Core.Api;
using ScriptWidget.Core.Hosting;
using ScriptWidget.Core.Packages;
using ScriptWidget.Core.Runtime;
using ScriptWidget.Studio.Services;

namespace ScriptWidget.Studio.Pages;

/// <summary>Independent native app.jsx window. No browser is constructed.</summary>
public sealed class InterfaceWindow : Window
{
    private static readonly Dictionary<string, InterfaceWindow> Windows = new(StringComparer.Ordinal);
    private readonly string installation;
    private readonly Draft? draft;
    private sealed record Draft(string Path, string Text);
    private readonly Grid root = new();
    private readonly StackPanel surface = new() { Spacing = 8, Margin = new Thickness(12) };
    private readonly TextBlock status = new() { Text = "Opening interface…", TextWrapping = TextWrapping.Wrap };
    private readonly StackPanel recovery = new() { Spacing = 10, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 560 };
    private readonly Button restart = new() { Content = "Restart" };
    private readonly Button exit = new() { Content = "Back to Widgets" };
    private readonly NativeInterfaceRenderer renderer;
    private readonly List<QueuedEvent> waiting = [];
    private NativeInterfaceExecutor? executor;
    private NativeRpc? rpc;
    private CancellationTokenSource? loading;
    private InterfaceFrame? frame;
    private bool closed, active = true, ready, suspended, transitioning, pumping, failed;
    private int generation, sequence, completed;
    private sealed record QueuedEvent(string Id, string Kind, int Sequence, JsonObject Payload);

    public static void Open(string installation)
    {
        if (Windows.TryGetValue(installation, out var existing)) { existing.Activate(); return; }
        var window = new InterfaceWindow(installation);
        Windows[installation] = window;
        window.Activate();
        _ = window.LoadAsync();
    }

    public static void OpenPreview(string installation, string path, string text)
    {
        var window = new InterfaceWindow(installation, new Draft(path, text));
        window.Activate();
        _ = window.LoadAsync();
    }

    private InterfaceWindow(string installation, Draft? draft = null)
    {
        this.installation = installation; this.draft = draft;
        Title = "ScriptWidget";
        AppWindow.Resize(new global::Windows.Graphics.SizeInt32(900, 680));
        renderer = new(surface, Send);
        root.Children.Add(surface);
        recovery.Children.Add(status); recovery.Children.Add(restart); recovery.Children.Add(exit);
        root.Children.Add(recovery);
        Content = root;
        restart.Click += (_, _) => _ = LoadAsync();
        exit.Click += (_, _) => Close();
        Activated += (_, args) => OnActivation(args.WindowActivationState != WindowActivationState.Deactivated);
        Closed += (_, _) => { closed = true; Stop(); if (draft is null) Windows.Remove(installation); };
    }

    private sealed record Snapshot(InstalledPackage Item, JsonObject Prepared, SharedScripts Scripts, StorageModule Storage, FetchModule Fetch)
    {
        public bool IsCurrent()
        {
            var current = AppServices.Library.FindByInstallation(Item.Installation);
            var files = Prepared.OptObject("fileSnapshot");
            if (current?.HasInterface != true || current.Directory != Item.Directory || files is null) return false;
            var disk = current.Files;
            if (!files.ContainsKey("widget.json") || !files.ContainsKey("app.jsx")) return false;
            var paths = disk.Paths().Take(4097).ToArray();
            if (paths.Length > 4096) return false;
            var visible = paths.Where(path => PackageCompiler.IsTextFile(path) &&
                !path.Split('/').Any(part => part.StartsWith('.') ||
                    part.Equals("__build", StringComparison.OrdinalIgnoreCase) ||
                    part.Equals("__compiled", StringComparison.OrdinalIgnoreCase))).ToHashSet(StringComparer.Ordinal);
            if (!visible.SetEquals(files.Select(pair => pair.Key))) return false;
            return files.All(pair => pair.Value is JsonValue value &&
                value.TryGetValue<string>(out var captured) && disk.ReadText(pair.Key) == captured);
        }
    }

    private Task<Snapshot> CaptureAsync(CancellationToken token) => AppServices.WithRuntime(runtime =>
    {
        token.ThrowIfCancellationRequested();
        var item = AppServices.Library.FindByInstallation(installation);
        if (item?.HasInterface != true) throw new InvalidOperationException("The widget interface is disabled or no longer installed.");
        var data = new Snapshot(item, runtime.Compiler.PrepareInterface(item.Files), runtime.Scripts, runtime.Storage, runtime.Fetch);
        var device = DeviceInfo.Device(); device["isdarkmode"] = DeviceInfo.IsDarkMode();
        var system = DeviceInfo.System(); system.Remove("thermalState"); system.Remove("brightness");
        data.Prepared["hostInfo"] = new JsonObject { ["device"] = device, ["system"] = system };
        token.ThrowIfCancellationRequested();
        if (!data.IsCurrent()) throw new InvalidOperationException("The package changed while opening it.");
        return data;
    });

    private Task<(JsonObject Prepared, SharedScripts Scripts)> CaptureDraftAsync(Draft input, CancellationToken token) => AppServices.WithRuntime(runtime =>
    {
        token.ThrowIfCancellationRequested();
        var item = AppServices.Library.FindByInstallation(installation) ?? throw new InvalidOperationException("Widget is no longer installed.");
        var paths = item.Files.Paths();
        if (paths.Count > 4096 || !paths.Contains(input.Path) || Encoding.UTF8.GetByteCount(input.Text) > 512 * 1024) throw new InvalidOperationException("Invalid preview source.");
        var text = new Dictionary<string, string>(StringComparer.Ordinal);
        var binary = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        long total = 0;
        foreach (var path in paths)
        {
            token.ThrowIfCancellationRequested();
            if (path.Split('/').Any(part => part.StartsWith('.') || part.Equals("__build", StringComparison.OrdinalIgnoreCase) || part.Equals("__compiled", StringComparison.OrdinalIgnoreCase))) continue;
            var content = path == input.Path ? input.Text : PackageCompiler.IsTextFile(path) ? item.Files.ReadText(path) : null;
            if (content is null) { binary[path] = []; continue; }
            var count = Encoding.UTF8.GetByteCount(content); total += count;
            if (count > 2 * 1024 * 1024 || total > 8 * 1024 * 1024) throw new InvalidOperationException("Preview exceeds package resource budget.");
            text[path] = content;
        }
        if (!text.ContainsKey("app.jsx") || !text.TryGetValue("widget.json", out var manifestText) || JsonNode.Parse(manifestText) is not JsonObject manifest) throw new InvalidOperationException("Create app.jsx and a valid manifest first.");
        if (!manifest.ContainsKey("interface")) manifest["interface"] = new JsonObject { ["entry"] = "app.jsx" };
        text["widget.json"] = manifest.ToJsonString();
        return (runtime.Compiler.PrepareInterface(new MemoryPackageFiles(text, binary)), runtime.Scripts);
    });

    private sealed class NativeRpc : IInterfaceRpc
    {
        private readonly Snapshot source;
        private readonly InterfaceStorage storage;
        private readonly ExecutionRequest request;
        private long lastReload;
        private int closeRequested;
        public bool CloseRequested => Volatile.Read(ref closeRequested) != 0;
        public IReadOnlySet<string> Methods { get; }
        public NativeRpc(Snapshot source)
        {
            this.source = source;
            request = new ExecutionRequest
            {
                Prepared = new PreparedPackage { Code = source.Prepared.OptString("code"), Manifest = source.Prepared.OptObject("manifest"), HasManifest = true },
                Files = source.Item.Files, PackageID = source.Item.Installation, OwnerIsCurrent = source.IsCurrent,
            };
            storage = new(source.Storage, request);
            var methods = InterfaceStorage.Methods.Concat(new[] { "ui.close", "ui.reloadWidget" }).ToHashSet(StringComparer.Ordinal);
            if (RuntimePolicy.HasPermission(request, "network")) methods.Add("http.request");
            Methods = methods;
        }
        public async Task<string> Invoke(string method, JsonNode? arguments, CancellationToken cancellation)
        {
            cancellation.ThrowIfCancellationRequested();
            if (!source.IsCurrent() || !Methods.Contains(method)) throw new InvalidOperationException("[interface:bridge_denied]");
            JsonNode? value;
            switch (method)
            {
                case "ui.close":
                    if (arguments is not null) throw new ArgumentException("[interface:invalid_arguments]");
                    Volatile.Write(ref closeRequested, 1); value = JsonValue.Create(true); break;
                case "ui.reloadWidget":
                    if (arguments is not null) throw new ArgumentException("[interface:invalid_arguments]");
                    var now = Environment.TickCount64;
                    if (lastReload != 0 && now - lastReload < 15000) value = JsonValue.Create(false);
                    else
                    {
                        lastReload = now;
                        var reply = await DesktopHost.SendAsync(new JsonObject { ["command"] = "refresh", ["package"] = source.Item.Installation }).WaitAsync(cancellation).ConfigureAwait(false);
                        value = JsonValue.Create(reply.OptBoolean("ok"));
                    }
                    break;
                case "http.request": value = await FetchAsync(arguments, cancellation).ConfigureAwait(false); break;
                default: value = storage.Invoke(method, arguments, () => !cancellation.IsCancellationRequested && source.IsCurrent()); break;
            }
            cancellation.ThrowIfCancellationRequested();
            if (!source.IsCurrent()) throw new InvalidOperationException("[interface:identity_changed]");
            return Json.Stringify(new JsonObject { ["ok"] = true, ["value"] = value });
        }

        private async Task<JsonNode?> FetchAsync(JsonNode? arguments, CancellationToken cancellation)
        {
            if (arguments is not JsonObject job || !RuntimePolicy.HasPermission(request, "network") || request.Session.Finished)
                throw new InvalidOperationException("[interface:bridge_denied]");
            var completion = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var registration = cancellation.Register(() =>
            {
                request.Session.Finished = true;
                request.Session.Cancellation.Cancel();
                completion.TrySetCanceled(cancellation);
            });
            source.Fetch.Start(request, "http.request", job, (ok, json) =>
            {
                try
                {
                    if (request.Session.Finished || !source.IsCurrent())
                        completion.TrySetException(new InvalidOperationException("[interface:identity_changed]"));
                    else if (!ok) completion.TrySetException(new InvalidOperationException("[interface:network_failed]"));
                    else completion.TrySetResult(JsonNode.Parse(json ?? "null"));
                }
                catch (Exception error) { completion.TrySetException(error); }
            });
            return await completion.Task.WaitAsync(cancellation).ConfigureAwait(false);
        }
    }

    private void Stop()
    {
        generation++;
        loading?.Cancel(); loading?.Dispose(); loading = null;
        executor?.Dispose(); executor = null; rpc = null;
        waiting.Clear(); frame = null; ready = suspended = transitioning = pumping = false;
        sequence = completed = 0; renderer.Clear();
    }
    private void Fail(string message)
    {
        Stop(); failed = true;
        status.Text = message; recovery.Visibility = Visibility.Visible; restart.IsEnabled = true;
    }

    private async Task LoadAsync()
    {
        Stop(); failed = false;
        if (closed || !active) return;
        var cancellation = loading = new CancellationTokenSource();
        var token = cancellation.Token;
        var epoch = generation;
        recovery.Visibility = Visibility.Visible; status.Text = "Opening interface…"; restart.IsEnabled = false;
        try
        {
            if (draft is { } input)
            {
                var preview = await CaptureDraftAsync(input, token);
                if (closed || epoch != generation || !active) return;
                Title = "Isolated draft preview — simulated reads and temporary storage";
                var isolated = executor = new NativeInterfaceExecutor(preview.Scripts, () => !token.IsCancellationRequested, new IsolatedInterfaceRpc());
                var started = await isolated.Start(preview.Prepared);
                if (closed || epoch != generation || executor != isolated) return;
                if (!started.Accepted || started.Frame is null) throw new InvalidOperationException(started.Error ?? "The draft did not render.");
                frame = InterfaceFrame.Decode(started.Frame); ready = true;
                renderer.Apply(frame, completed, active); recovery.Visibility = Visibility.Collapsed;
                return;
            }
            var data = await CaptureAsync(token);
            if (closed || epoch != generation || !active) return;
            Title = data.Item.DisplayName;
            renderer.ReadImage = path => !token.IsCancellationRequested && data.IsCurrent() && data.Item.Files is DiskPackageFiles files ? files.ReadInterfaceImage(path) : null;
            var adapter = rpc = new NativeRpc(data);
            var current = executor = new NativeInterfaceExecutor(data.Scripts, data.IsCurrent, adapter);
            var result = await current.Start(data.Prepared);
            if (closed || epoch != generation || executor != current) return;
            if (adapter.CloseRequested) { Close(); return; }
            if (!result.Accepted || result.Frame is null) throw new InvalidOperationException(result.Error ?? "The interface did not render.");
            frame = InterfaceFrame.Decode(result.Frame);
            ready = true;
            renderer.Apply(frame, completed, active);
            recovery.Visibility = Visibility.Collapsed;
            if (data.Item.Manifest.OptObject("interface")?.OptString("presentation") == "fullscreen")
                AppWindow.SetPresenter(AppWindowPresenterKind.FullScreen);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { if (!closed && epoch == generation) Fail(error.Message); }
    }

    private int Send(InterfaceNode node, string kind, JsonNode? value, bool input)
    {
        if (!active || !ready || suspended || transitioning || frame is null || executor is null) return 0;
        var id = node.Handler(kind);
        if (id.Length == 0) return 0;
        var next = input ? ++sequence : 0;
        var payload = new JsonObject { ["revision"] = frame.Revision, ["id"] = id, ["kind"] = kind, ["value"] = value };
        if (input) payload["inputSequence"] = next;
        if (Encoding.UTF8.GetByteCount(Json.Stringify(payload)) > 64 * 1024) return 0;
        if (kind == "onInput" && waiting.LastOrDefault() is { } tail && tail.Id == id && tail.Kind == kind)
            waiting.RemoveAt(waiting.Count - 1);
        if (waiting.Count >= 64) return 0;
        waiting.Add(new(id, kind, next, payload));
        // Start after the native control records its pending input sequence.
        DispatcherQueue.TryEnqueue(() => _ = PumpAsync());
        return next;
    }
    private async Task PumpAsync()
    {
        if (pumping || !active || !ready || suspended || transitioning || executor is null) return;
        var current = executor;
        var epoch = generation;
        pumping = true;
        try
        {
            while (waiting.Count > 0 && active && epoch == generation)
            {
                var next = waiting[0]; waiting.RemoveAt(0);
                var result = await current.Dispatch(next.Payload);
                if (closed || epoch != generation || current != executor) return;
                if (rpc?.CloseRequested == true) { Close(); return; }
                if (result.Error is not null) { Fail(result.Error); return; }
                completed = Math.Max(completed, next.Sequence);
                if (result.Frame is not null) frame = InterfaceFrame.Decode(result.Frame);
                if (frame is not null) renderer.Apply(frame, completed, active);
            }
        }
        catch (Exception error) { if (!closed && epoch == generation) Fail(error.Message); }
        finally { if (epoch == generation) pumping = false; }
    }
    private void OnActivation(bool foreground)
    {
        if (closed || foreground == active) return;
        active = foreground;
        renderer.SetActive(false);
        if (!foreground)
        {
            waiting.Clear(); completed = sequence;
            // An arbitrary in-flight user continuation cannot safely be retained.
            if (!ready || pumping || transitioning) { Stop(); return; }
            if (!suspended) _ = TransitionAsync(false);
            return;
        }
        if (failed) return;
        if (executor is null) { _ = LoadAsync(); return; }
        if (!transitioning && suspended) _ = TransitionAsync(true);
        else if (!transitioning && ready) renderer.SetActive(true);
    }
    private async Task TransitionAsync(bool resume)
    {
        var current = executor;
        if (current is null || transitioning) return;
        var epoch = generation;
        transitioning = true;
        try
        {
            var result = await (resume ? current.Resume() : current.Pause());
            if (closed || epoch != generation || current != executor) return;
            transitioning = false;
            if (!result.Accepted || result.Error is not null)
            {
                Fail(result.Error ?? "Interface lifecycle transition failed."); return;
            }
            if (rpc?.CloseRequested == true) { Close(); return; }
            suspended = !resume;
            if (result.Frame is not null) frame = InterfaceFrame.Decode(result.Frame);
            if (frame is not null) renderer.Apply(frame, completed, active && !suspended);
            if (active == suspended) _ = TransitionAsync(active);
        }
        catch (Exception error) { if (!closed && epoch == generation) Fail(error.Message); }
    }
}
