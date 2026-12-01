using System.Text.Json.Nodes;
using ScriptWidget.Core.Runtime;
using ScriptWidget.Core.Tests.Api;

namespace ScriptWidget.Core.Tests.Runtime;

public sealed class NativeInterfaceExecutionTests(ScriptRuntimeFixture runtime) : IClassFixture<ScriptRuntimeFixture>
{
    private sealed class Rpc : IInterfaceRpc
    {
        public IReadOnlySet<string> Methods { get; } = new HashSet<string> { "storage.getString" };
        public int Calls;
        public Task<string> Invoke(string method, JsonNode? arguments, CancellationToken cancellation)
        {
            cancellation.ThrowIfCancellationRequested();
            Assert.Equal("storage.getString", method);
            Interlocked.Increment(ref Calls);
            return Task.FromResult("""{"ok":true,"value":"saved"}""");
        }
    }

    private JsonObject Prepare() => runtime.Compiler.PrepareInterface(new MemoryPackageFiles(new Dictionary<string, string>
    {
        ["widget.json"] = """
        {"entry":"main.jsx","formatVersion":2,"id":"com.example.interface","name":"Test","permissions":["storage"],"networkDomains":[],"plugins":[],"runtimeVersion":"1.0","supportedFamilies":["systemSmall"],"version":"1.0.0","interface":{"entry":"app.jsx"}}
        """,
        ["main.jsx"] = "$render(<text>widget</text>);",
        ["app.jsx"] = """
        let count = 0;
        const saved = await $storage.getString("count");
        function draw() {
          $render(<button onClick={() => { count++; draw(); }}>{saved}:{count}</button>);
        }
        draw();
        """,
    }));

    [Fact]
    public async Task DraftManifestDoesNotGrantSystemOrPersistentStorageAuthority()
    {
        var prepared = Prepare();
        prepared["code"] = """
            async function $main() {
              let denied=0;
              for(const f of [()=>$storage.setString("a","b"),()=>fetch("https://example.com"),()=>$calendar.delete({id:"x"}),()=>$contacts.selected()]){
                try { await f() } catch(e) { denied++ }
              }
              $render(String(denied))
            }
            """;
        using var executor = new NativeInterfaceExecutor(runtime.Scripts, () => true, new IsolatedInterfaceRpc());
        var start = await executor.Start(prepared);
        Assert.True(start.Accepted, start.Error);
        Assert.Equal("2", Json.ParseObject(start.Frame!)["tree"]!.GetValue<string>());
    }

    [Fact]
    public async Task PreservesStateAndRevokesOwner()
    {
        var owner = 1;
        var rpc = new Rpc();
        using var executor = new NativeInterfaceExecutor(runtime.Scripts, () => Volatile.Read(ref owner) != 0, rpc);
        var start = await executor.Start(Prepare());
        Assert.True(start.Accepted, start.Error);
        var frame = Json.ParseObject(start.Frame!);
        var node = frame["tree"]!.AsObject();
        var id = node["events"]!["onClick"]!.GetValue<string>();
        var click = new JsonObject { ["revision"] = frame["revision"]!.DeepClone(), ["kind"] = "onClick", ["id"] = id, ["value"] = null };
        var first = await executor.Dispatch(click);
        Assert.True(first.Accepted, first.Error);
        Assert.Contains("1", first.Frame);
        Assert.True((await executor.Pause()).Accepted);
        Assert.False((await executor.Dispatch(click)).Accepted);
        Assert.True((await executor.Resume()).Accepted);
        var second = await executor.Dispatch(click);
        Assert.True(second.Accepted, second.Error);
        Assert.Contains("2", second.Frame);
        Assert.Equal(1, rpc.Calls);
        Volatile.Write(ref owner, 0);
        Assert.False((await executor.Dispatch(click)).Accepted);
    }
}
