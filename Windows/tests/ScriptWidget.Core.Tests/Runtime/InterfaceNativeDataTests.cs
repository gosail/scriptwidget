using System.Text.Json.Nodes;
using System.Security.Cryptography;
using System.Text;
using ScriptWidget.Core.Api;
using ScriptWidget.Core.Runtime;

namespace ScriptWidget.Core.Tests.Runtime;

public sealed class InterfaceNativeDataTests
{
    [Fact]
    public void FlattenedKeysRemainStableAndDuplicateKeysAreRejected()
    {
        const string a = """{"tag":"textfield","props":{"key":"a"},"events":{"onInput":"e1"},"children":[]}""";
        const string b = """{"tag":"text","props":{"key":"b"},"events":{},"children":["B"]}""";
        var first = InterfaceFrame.Decode("{\"revision\":1,\"tree\":[" + a + ",[" + b + "]]}");
        var second = InterfaceFrame.Decode("{\"revision\":2,\"tree\":[null,[" + b + "," + a + "]]}");
        Assert.Equal(first.Nodes[0].Identity, second.Nodes[1].Identity);
        Assert.Equal(first.Nodes[1].Identity, second.Nodes[0].Identity);
        Assert.Throws<InvalidOperationException>(() => InterfaceFrame.Decode("{\"revision\":3,\"tree\":[" + a + ",[" + a + "]]}"));
    }

    [Fact]
    public void RejectsWebViewsAndOversizedUtf8Frames()
    {
        Assert.Throws<InvalidOperationException>(() => InterfaceFrame.Decode("""{"revision":1,"tree":{"tag":"webview","props":{},"events":{},"children":[]}}"""));
        Assert.Throws<InvalidOperationException>(() => InterfaceFrame.Decode("{\"revision\":1,\"tree\":\"" + new string('雪', 180000) + "\"}"));
    }

    [Fact]
    public void StorageAdapterSharesWidgetNamespaceAndPreservesCas()
    {
        var directory = Path.Combine(Path.GetTempPath(), "sw-interface-" + Guid.NewGuid());
        try
        {
            var storage = new StorageModule(directory);
            var request = new ExecutionRequest { Prepared = new PreparedPackage { Code = "" }, Files = new MemoryPackageFiles(new Dictionary<string,string>()), PackageID = "a" };
            var adapter = new InterfaceStorage(storage, request);
            Assert.True(storage.SetString("a", "count", "1"));
            Assert.Equal("1", adapter.Invoke("storage.getString", Json.Parse("""["count"]"""))!.GetValue<string>());
            Assert.True(adapter.Invoke("storage.compareAndSetString", Json.Parse("""["count","1","2"]"""))!.GetValue<bool>());
            Assert.Equal("2", storage.GetString("a", "count"));
            Assert.Equal("", storage.GetString("b", "count"));
            Assert.Throws<ArgumentException>(() => adapter.Invoke("storage.getString", Json.Parse("""["count","b"]""")));
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    [Fact]
    public void StorageTransactionChecksRevocationAndReleasesMutex()
    {
        var directory = Path.Combine(Path.GetTempPath(), "sw-interface-" + Guid.NewGuid());
        try
        {
            var storage = new StorageModule(directory);
            var request = new ExecutionRequest { Prepared = new PreparedPackage { Code = "" }, Files = new MemoryPackageFiles(new Dictionary<string,string>()), PackageID = "a" };
            var adapter = new InterfaceStorage(storage, request);
            Assert.True(storage.SetString("a", "count", "1"));
            Assert.Throws<InvalidOperationException>(() => adapter.Invoke("storage.compareAndSetString", Json.Parse("""["count","1","2"]"""), () => false));
            Assert.Equal("1", storage.GetString("a", "count"));
            Assert.True(adapter.Invoke("storage.compareAndSetString", Json.Parse("""["count","1","2"]"""), () => true)!.GetValue<bool>());
            Assert.Equal("2", storage.GetString("a", "count"));
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    [Fact]
    public async Task IndependentMutexHandleBlocksStorageAndReleasesOnExit()
    {
        var directory = Path.Combine(Path.GetTempPath(), "sw-interface-" + Guid.NewGuid());
        try
        {
            var storage = new StorageModule(directory);
            var file = Path.Combine(directory, Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("a"))) + ".json");
            using var held = new ManualResetEventSlim();
            using var release = new ManualResetEventSlim();
            var holder = Task.Run(() =>
            {
                using var mutex = new Mutex(false, StorageModule.LockName(file));
                Assert.True(mutex.WaitOne(TimeSpan.FromSeconds(5)));
                try { held.Set(); Assert.True(release.Wait(TimeSpan.FromSeconds(10))); }
                finally { mutex.ReleaseMutex(); }
            });
            try
            {
                Assert.True(held.Wait(TimeSpan.FromSeconds(5)));
                Assert.False(storage.SetString("a", "count", "denied"));
            }
            finally { release.Set(); await holder; }
            Assert.True(storage.SetString("a", "count", "allowed"));
            Assert.Equal("allowed", storage.GetString("a", "count"));
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }
}
