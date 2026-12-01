using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ScriptWidget.Core.Js;

namespace ScriptWidget.Core.Runtime;

public sealed record InterfaceTurn(bool Accepted, string? Frame, string? Error = null);

/// <summary>Explicitly authorized interface methods; never dispatch arbitrary widget-native operations.</summary>
public interface IInterfaceRpc
{
    IReadOnlySet<string> Methods { get; }
    Task<string> Invoke(string method, JsonNode? arguments, CancellationToken cancellation);
}

/// <summary>Draft preview has no installed-package or system authority.</summary>
public sealed class IsolatedInterfaceRpc : IInterfaceRpc
{
    public IReadOnlySet<string> Methods { get; } = new HashSet<string> { "preview.local" };
    public Task<string> Invoke(string method, JsonNode? arguments, CancellationToken cancellation) =>
        Task.FromResult("{\"ok\":false,\"error\":\"[interface:preview_denied]\"}");
}

/// <summary>One persistent QuickJS realm. All engine operations, including disposal,
/// run on the dedicated large-stack JS worker. UI callers await data-only results.</summary>
public sealed class NativeInterfaceExecutor : IDisposable
{
    private const int TurnMilliseconds = 5000;
    private readonly SharedScripts scripts;
    private readonly Func<bool> ownerIsCurrent;
    private readonly IInterfaceRpc rpc;
    private readonly HashSet<string> methods;
    private readonly JsWorker lane = new("scriptwidget-interface", 8 * 1024 * 1024);
    private readonly string token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
    private readonly CancellationTokenSource cancellation = new();
    private readonly object gate = new();
    private readonly ConcurrentQueue<(int Id, string Value)> replies = new();
    private readonly HashSet<int> pending = [];
    private int closed, busy, foreground = 1;
    // Engine-thread confined state.
    private QuickJs? engine;
    private string phase = "idle", turn = "";
    private JsonObject? completion;
    private string? failure, latestFrame;
    private long lastRevision;
    private int lastRpc;

    public NativeInterfaceExecutor(SharedScripts scripts, Func<bool> ownerIsCurrent, IInterfaceRpc rpc)
    {
        this.scripts = scripts;
        this.ownerIsCurrent = ownerIsCurrent;
        this.rpc = rpc;
        methods = new(rpc.Methods, StringComparer.Ordinal);
        if (methods.Count > 64 || methods.Any(name => !Regex.IsMatch(name, "^[a-z][A-Za-z0-9.]{0,63}$")))
        {
            lane.Dispose();
            cancellation.Dispose();
            throw new ArgumentException("Invalid interface capabilities.");
        }
    }

    public Task<InterfaceTurn> Start(JsonObject prepared, JsonObject? route = null) =>
        Submit("start", Json.Stringify(prepared), Json.Stringify(route ?? new JsonObject()));
    public Task<InterfaceTurn> Dispatch(JsonObject input) => Submit("dispatch", Json.Stringify(input));
    public Task<InterfaceTurn> Pause()
    {
        Volatile.Write(ref foreground, 0);
        return Submit("pause");
    }
    public Task<InterfaceTurn> Resume() => Submit("resume");

    private Task<InterfaceTurn> Submit(string kind, string? first = null, string? second = null)
    {
        lock (gate)
        {
            if (closed != 0 || busy != 0)
                return Task.FromResult(new InterfaceTurn(false, null, "[interface:busy_or_closed]"));
            busy = 1;
            var result = new TaskCompletionSource<InterfaceTurn>(TaskCreationOptions.RunContinuationsAsynchronously);
            lane.Post(() =>
            {
                InterfaceTurn outcome;
                try { outcome = RunTurn(kind, first, second); }
                catch (Exception error)
                {
                    outcome = new(false, null, Limit(error.Message));
                    Dispose();
                }
                lock (gate) busy = 0;
                result.TrySetResult(outcome);
            });
            return result.Task;
        }
    }

    private static string Limit(string value) => value.Length <= 512 ? value : value[..512];
    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
    private void CheckOwner() => Check(Volatile.Read(ref closed) == 0 && ownerIsCurrent(), "[interface:identity_changed]");
    private static bool Within(string? text, int bytes) => text is null || Encoding.UTF8.GetByteCount(text) <= bytes;

    private void Initialize()
    {
        engine = new QuickJs(Host);
        engine.SetDeadline(TurnMilliseconds);
        engine.Evaluate(scripts.Text("interface-core.js"), "interface-core.js");
        engine.Evaluate("ScriptWidgetInterfaceCore.installQuickJSInterface(globalThis)", "interface-boot.js");
        Check(engine.Call("__swInterfaceBoot", token, Json.Stringify(Json.Array(methods.Order(StringComparer.Ordinal)))) == "1", "[interface:boot_denied]");
    }

    private InterfaceTurn RunTurn(string kind, string? first, string? second)
    {
        CheckOwner();
        var allowed = kind switch
        {
            "start" => phase == "idle" && Volatile.Read(ref foreground) != 0,
            "dispatch" => phase == "ready" && Volatile.Read(ref foreground) != 0,
            "pause" => phase == "ready",
            "resume" => phase == "paused",
            _ => false,
        };
        if (!allowed) return new(false, null, "[interface:invalid_phase]");
        Check(Within(first, kind == "start" ? 32 * 1024 * 1024 : 64 * 1024) && Within(second, 8192), "[interface:payload_limit]");
        if (kind == "resume") Volatile.Write(ref foreground, 1);
        turn = kind; completion = null; failure = null; latestFrame = null;
        var deadline = Environment.TickCount64 + TurnMilliseconds;
        if (kind == "start") Initialize();
        var current = engine ?? throw new InvalidOperationException("[interface:closed]");
        var remaining = deadline - Environment.TickCount64;
        Check(remaining > 0, "[interface:timeout]");
        current.SetDeadline(remaining);
        Check(current.Call("__swInterfaceCommand", token, kind, first, second) == "1", "[interface:command_denied]");
        while (true)
        {
            Check(Volatile.Read(ref closed) == 0, "[interface:closed]");
            Check(Environment.TickCount64 < deadline, "[interface:timeout]");
            current.RunJobs();
            if (failure is not null) throw new InvalidOperationException(failure);
            if (completion is not null) break;
            if (replies.TryDequeue(out var reply))
            {
                if (!pending.Remove(reply.Id)) continue;
                CheckOwner();
                current.Call("__swInterfaceCommand", token, "resolve", reply.Id.ToString(System.Globalization.CultureInfo.InvariantCulture), reply.Value);
            }
            else Thread.Sleep(10);
        }
        CheckOwner();
        Check(pending.Count == 0, "[interface:detached_rpc]");
        current.SetDeadline(0);
        var accepted = completion!["ok"]!.GetValue<bool>();
        var detail = completion.OptString("detail");
        if (!accepted && kind != "dispatch") throw new InvalidOperationException(detail.Length == 0 ? "[interface:transition_failed]" : detail);
        phase = kind switch { "start" or "resume" => "ready", "pause" => "paused", _ => phase };
        turn = "";
        return new(accepted, latestFrame, detail.Length == 0 ? null : detail);
    }

    private string? Host(string operation, string? payload)
    {
        CheckOwner();
        Check(turn.Length != 0, "[interface:no_operation]");
        var data = payload ?? "";
        Check(Within(data, 1024 * 1024), "[interface:payload_limit]");
        switch (operation)
        {
            case "interface.frame":
                Check(Volatile.Read(ref foreground) != 0 && turn != "pause", "[interface:paused]");
                Check(Within(data, 512 * 1024), "[interface:payload_limit]");
                var frame = Json.ParseObject(data);
                var revision = frame["revision"]!.GetValue<long>();
                Check(revision > lastRevision && frame.ContainsKey("tree"), "[interface:invalid_frame]");
                lastRevision = revision; latestFrame = data;
                break;
            case "interface.complete":
                var done = Json.ParseObject(data);
                Check(completion is null && done.OptString("kind") == turn && done["ok"] is JsonValue value && value.TryGetValue<bool>(out _), "[interface:invalid_completion]");
                completion = done;
                break;
            case "interface.error":
                failure = Limit(data);
                break;
            case "interface.invoke":
                Check(Volatile.Read(ref foreground) != 0 && turn != "pause", "[interface:paused]");
                var request = Json.ParseObject(data);
                var id = request["id"]!.GetValue<int>();
                var method = request.OptString("method");
                Check(id > lastRpc && pending.Count < 16 && methods.Contains(method), "[interface:bridge_denied]");
                lastRpc = id;
                var args = request.OptString("args");
                Check(Within(args, 512 * 1024), "[interface:payload_limit]");
                var arguments = Json.Parse(args);
                pending.Add(id);
                _ = CompleteRpc(id, method, arguments);
                break;
            default:
                throw new InvalidOperationException("[interface:bridge_denied]");
        }
        return null;
    }

    private async Task CompleteRpc(int id, string method, JsonNode? arguments)
    {
        string response;
        try
        {
            response = await rpc.Invoke(method, arguments, cancellation.Token).ConfigureAwait(false);
            if (response is null || !Within(response, 512 * 1024))
                throw new InvalidOperationException("[interface:payload_limit]");
        }
        catch (Exception error)
        {
            // Do not expose arbitrary native exception text or provider details.
            var code = PublicRpcError(error);
            response = Json.Stringify(new JsonObject { ["ok"] = false, ["error"] = code });
        }
        if (Volatile.Read(ref closed) == 0) replies.Enqueue((id, response));
    }

    private static string PublicRpcError(Exception error)
    {
        if (error is ScriptWidget.Core.Api.SystemReject)
        {
            foreach (var code in Enum.GetValues<ScriptWidget.Core.Api.SystemServiceError>())
            {
                var prefix = "[" + ScriptWidget.Core.Api.SystemServiceErrors.Code(code) + "]";
                if (error.Message.StartsWith(prefix, StringComparison.Ordinal)) return prefix;
            }
        }
        return "[interface:bridge_error]";
    }

    public void Dispose()
    {
        lock (gate)
        {
            if (closed != 0) return;
            Volatile.Write(ref foreground, 0);
            Volatile.Write(ref closed, 1);
            lane.Post(() =>
            {
                try { engine?.Dispose(); }
                finally { engine = null; pending.Clear(); replies.Clear(); phase = "closed"; turn = ""; }
            });
            lane.Dispose();
        }
        // Do not execute arbitrary cancellation callbacks while holding the gate.
        // The token source stays alive for outstanding asynchronous RPC tasks.
        _ = cancellation.CancelAsync();
    }
}
