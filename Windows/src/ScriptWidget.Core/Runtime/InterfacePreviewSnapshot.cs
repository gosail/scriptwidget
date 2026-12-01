using System.Text;
using ScriptWidget.Core.Packages;

namespace ScriptWidget.Core.Runtime;

/// <summary>Bounded detached text and package-image snapshot for a draft interface.
/// Never retains a disk reader or grants a production capability.</summary>
public sealed class InterfacePreviewSnapshot
{
    private readonly MemoryPackageFiles files;
    private readonly HashSet<string> images;
    private InterfacePreviewSnapshot(MemoryPackageFiles files, HashSet<string> images)
    {
        this.files = files; this.images = images;
    }

    public IPackageFiles Files => files;
    public byte[]? ReadImage(string path) => images.Contains(path) ? files.ReadBytes(path)?.ToArray() : null;

    public static InterfacePreviewSnapshot Capture(DiskPackageFiles disk, IReadOnlyDictionary<string, string> drafts, CancellationToken cancellation)
    {
        const int maxAsset = 2 * 1024 * 1024, maxText = 8 * 1024 * 1024, maxBinary = 16 * 1024 * 1024;
        var paths = disk.Paths();
        bool Visible(string path) => !path.Split('/').Any(part => part.StartsWith('.') ||
            part.Equals("__build", StringComparison.OrdinalIgnoreCase) ||
            part.Equals("__compiled", StringComparison.OrdinalIgnoreCase));
        if (paths.Count > 4096 || drafts.Count > 128) throw new InvalidOperationException("Invalid preview source.");
        long draftBytes = 0;
        foreach (var (path, content) in drafts)
        {
            cancellation.ThrowIfCancellationRequested();
            var size = Encoding.UTF8.GetByteCount(content);
            draftBytes += size;
            if (!paths.Contains(path, StringComparer.Ordinal) || !Visible(path) || !PackageCompiler.IsTextFile(path) ||
                size > 512 * 1024 || draftBytes > maxText) throw new InvalidOperationException("Invalid preview source.");
        }
        var text = new Dictionary<string, string>(StringComparer.Ordinal);
        var binary = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        var images = new HashSet<string>(StringComparer.Ordinal);
        long total = 0, binaryTotal = 0;
        foreach (var path in paths)
        {
            cancellation.ThrowIfCancellationRequested();
            if (!Visible(path)) continue;
            var content = drafts.TryGetValue(path, out var edit) ? edit : PackageCompiler.IsTextFile(path) ? disk.ReadText(path) : null;
            if (content is not null)
            {
                var count = Encoding.UTF8.GetByteCount(content); total += count;
                if (count > maxAsset || total > maxText) throw new InvalidOperationException("Preview exceeds package resource budget.");
                text[path] = content;
                continue;
            }
            var image = disk.ReadInterfaceImage(path);
            var bytes = image ?? disk.ReadBytes(path, maxAsset);
            if (bytes is not null && binaryTotal + bytes.Length <= maxBinary)
            {
                binaryTotal += bytes.Length;
                binary[path] = bytes;
                if (image is not null) images.Add(path);
            }
            else binary[path] = [];
        }
        cancellation.ThrowIfCancellationRequested();
        if (!text.ContainsKey("app.jsx") || !text.TryGetValue("widget.json", out var manifestText) ||
            System.Text.Json.Nodes.JsonNode.Parse(manifestText) is not System.Text.Json.Nodes.JsonObject manifest)
            throw new InvalidOperationException("Create app.jsx and a valid manifest first.");
        if (!manifest.ContainsKey("interface")) manifest["interface"] = new System.Text.Json.Nodes.JsonObject { ["entry"] = "app.jsx" };
        text["widget.json"] = manifest.ToJsonString();
        return new InterfacePreviewSnapshot(new MemoryPackageFiles(text, binary), images);
    }
}
