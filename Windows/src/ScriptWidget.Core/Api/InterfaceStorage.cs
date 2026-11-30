using System.Text;
using System.Text.Json.Nodes;
using ScriptWidget.Core.Runtime;

namespace ScriptWidget.Core.Api;

/// <summary>Interface storage uses the existing Widget storage, keys, limits and namespace.
/// The caller owns installation validation and must never accept an owner ID from script.</summary>
public sealed class InterfaceStorage(StorageModule storage, ExecutionRequest request)
{
    private static readonly Dictionary<string, int> Arity = new(StringComparer.Ordinal)
    {
        ["getString"]=1, ["getJSON"]=1, ["setString"]=2, ["setJSON"]=2,
        ["compareAndSetString"]=3, ["compareAndSetJSON"]=3, ["remove"]=1, ["keys"]=0, ["clear"]=0,
    };
    public static IReadOnlySet<string> Methods { get; } = Arity.Keys.Select(name => "storage." + name).ToHashSet(StringComparer.Ordinal);
    public JsonNode? Invoke(string method, JsonNode? arguments, Func<bool>? ownerIsCurrent = null)
    {
        if (!Methods.Contains(method) || arguments is not JsonArray args ||
            !Arity.TryGetValue(method["storage.".Length..], out var length) || args.Count != length)
            throw new ArgumentException("[interface:invalid_arguments]");
        var name = method["storage.".Length..];
        var type = name.EndsWith("JSON", StringComparison.Ordinal) ? "j" : "s";
        var payload = new JsonObject();
        if (length > 0)
        {
            var key = args[0]?.GetValue<string>() ?? throw new ArgumentException("[interface:invalid_key]");
            if (key.Length == 0 || Encoding.UTF8.GetByteCount(key) > 256) throw new ArgumentException("[interface:invalid_key]");
            payload["key"] = key;
        }
        string Value(int index) => type == "j" ? args[index] is JsonObject obj ? Json.Stringify(obj) : throw new ArgumentException("[interface:invalid_arguments]") :
            args[index]?.GetValue<string>() ?? throw new ArgumentException("[interface:invalid_arguments]");
        string operation;
        switch (name)
        {
            case "getString": case "getJSON": operation = "get"; break;
            case "setString": case "setJSON": operation = "set"; payload["t"]=type; payload["v"]=Value(1); break;
            case "compareAndSetString": case "compareAndSetJSON": operation = "cas"; payload["t"]=type; payload["expected"]=Value(1); payload["v"]=Value(2); break;
            default: operation = name; break;
        }
        var result = Json.Parse(storage.CallGuarded(request, "storage." + operation, Json.Stringify(payload), ownerIsCurrent) ?? "null");
        if (operation != "get") return result;
        var entry = result as JsonObject;
        var stored = entry.OptString("t") == type ? entry.OptStringOrNull("v") : null;
        return type == "j" ? (stored is null ? new JsonObject() : Json.ParseObject(stored)) : JsonValue.Create(stored ?? "");
    }
}
