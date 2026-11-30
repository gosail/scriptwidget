using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ScriptWidget.Core.Runtime;

/// <summary>Data-only native frame decoder. Stable identities follow flattened JSX siblings.</summary>
public sealed record InterfaceNode(string Identity, string Tag, JsonObject Props, JsonObject Events, IReadOnlyList<InterfaceNode> Children, string? Literal = null)
{
    public string Text => Literal ?? string.Concat(Children.Select(child => child.Text));
    public string Handler(string kind) => Events.OptString(kind);
}
public sealed record InterfaceFrame(long Revision, IReadOnlyList<InterfaceNode> Nodes, string? AckId, int AckSequence)
{
    private static readonly HashSet<string> Forbidden = new(StringComparer.Ordinal) { "webview", "iframe", "html", "script", "object", "embed" };
    private static readonly HashSet<string> EventNames = new(StringComparer.Ordinal) { "onClick", "onInput", "onChange", "onSubmit" };
    public static InterfaceFrame Decode(string json)
    {
        if (Encoding.UTF8.GetByteCount(json) > 512 * 1024) throw Invalid("tree_limit");
        var frame = Json.ParseObject(json);
        var revision = frame["revision"]?.GetValue<long>() ?? 0;
        if (revision <= 0 || !frame.ContainsKey("tree")) throw Invalid("invalid_frame");
        int count = 0;
        IReadOnlyList<InterfaceNode> Walk(JsonNode? value, string parent, int depth)
        {
            var flat = new List<(JsonNode Node, int Depth)>();
            void Flatten(JsonNode? item, int level)
            {
                if (++count > 4096 || level > 48) throw Invalid("tree_limit");
                if (item is JsonArray array) foreach (var child in array) Flatten(child, level + 1);
                else if (item is not null) flat.Add((item, level));
            }
            Flatten(value, depth);
            var result = new List<InterfaceNode>();
            var keys = new HashSet<string>(StringComparer.Ordinal);
            for (int i = 0; i < flat.Count; i++)
            {
                var (item, level) = flat[i];
                if (item is JsonValue scalar && scalar.TryGetValue<string>(out var literal))
                {
                    result.Add(new(parent + "/i:" + i + ":text", "#text", new(), new(), [], literal));
                    continue;
                }
                if (item is not JsonObject obj) throw Invalid("invalid_node");
                var tag = obj.OptString("tag");
                if (!Regex.IsMatch(tag, "^[a-z][a-z0-9-]{0,31}$") || Forbidden.Contains(tag)) throw Invalid("unsupported_tag");
                var props = obj.OptObject("props") ?? throw Invalid("invalid_prop");
                var events = obj.OptObject("events") ?? throw Invalid("invalid_event");
                if (props.Count > 128 || events.Any(pair => !EventNames.Contains(pair.Key) || !pair.Value.IsString() || !Regex.IsMatch(pair.Value!.GetValue<string>(), "^e[0-9]+$"))) throw Invalid("invalid_event");
                string key = "i:" + i;
                if (props.TryGetPropertyValue("key", out var raw))
                {
                    if (raw is null || !raw.IsString() && (!raw.IsNumber() || raw.AsDouble() is not double number || !double.IsFinite(number) || number != Math.Truncate(number) || Math.Abs(number) > 9007199254740991d)) throw Invalid("invalid_key");
                    var text = raw.AsText() ?? "";
                    if (text.Length > 128) throw Invalid("invalid_key");
                    key = "k:" + text;
                }
                if (!keys.Add(key)) throw Invalid("duplicate_key");
                var identity = parent + "/" + key.Length + ":" + key + ":" + tag;
                result.Add(new(identity, tag, props, events, Walk(obj["children"], identity, level + 1)));
            }
            return result;
        }
        var ack = frame.OptObject("inputAck");
        return new(revision, Walk(frame["tree"], "root", 0), ack.OptStringOrNull("id"), ack.OptInt("sequence"));
    }

    private static InvalidOperationException Invalid(string code) => new("[interface:" + code + "]");
}
