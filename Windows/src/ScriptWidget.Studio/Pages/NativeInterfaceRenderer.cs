using System.Text.Json.Nodes;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;
using ScriptWidget.Core;
using ScriptWidget.Core.Runtime;

namespace ScriptWidget.Studio.Pages;

/// <summary>Native WinUI presentation. Callbacks carry data-only events, never JS handles.
/// Retains controls with continuously mounted keys and suppresses programmatic input changes.</summary>
internal sealed class NativeInterfaceRenderer(StackPanel root, Func<InterfaceNode, string, JsonNode?, bool, int> dispatch)
{
    private sealed class Record(FrameworkElement view, InterfaceNode node)
    {
        public FrameworkElement View = view;
        public InterfaceNode Node = node;
        public Panel? Children;
        public List<Record> Records = [];
        public int Pending;
        public string? ImagePath;
        public int ImageVersion;
        public bool Mounted = true, Updating;
        public string Handler => Node.Handler("onInput").Length > 0 ? "onInput" : "onChange";
    }
    private List<Record> records = [];
    private InterfaceFrame? frame;
    private int completed;
    private bool active;
    public Func<string, byte[]?>? ReadImage { get; set; }
    public void Clear()
    {
        foreach (var record in records) Unmount(record);
        records.Clear(); root.Children.Clear(); frame = null; completed = 0; ReadImage = null;
    }
    public void Apply(InterfaceFrame next, int completedSequence, bool enabled)
    {
        if (frame is not null && next.Revision < frame.Revision) return;
        frame = next; completed = completedSequence; active = enabled;
        records = Reconcile(root, records, next.Nodes, enabled);
    }
    public void SetActive(bool enabled)
    {
        active = enabled;
        if (frame is not null) records = Reconcile(root, records, frame.Nodes, enabled);
    }
    private static void Unmount(Record record)
    {
        record.Mounted = false; record.ImageVersion++;
        if (record.View is Image image) image.Source = null;
        foreach (var child in record.Records) Unmount(child);
    }
    private List<Record> Reconcile(Panel panel, List<Record> old, IReadOnlyList<InterfaceNode> nodes, bool enabled)
    {
        var byKey = old.ToDictionary(x => x.Node.Identity, StringComparer.Ordinal);
        var next = new List<Record>(nodes.Count);
        foreach (var node in nodes)
        {
            if (!byKey.Remove(node.Identity, out var record))
                record = Create(node);
            Configure(record, node, enabled);
            next.Add(record);
        }
        foreach (var removed in byKey.Values)
        {
            Unmount(removed); panel.Children.Remove(removed.View);
        }
        for (int index = 0; index < next.Count; index++)
        {
            var view = next[index].View;
            if (index < panel.Children.Count && ReferenceEquals(panel.Children[index], view)) continue;
            // Moving an existing keyed view preserves its object and local draft.
            if (panel.Children.Contains(view)) panel.Children.Remove(view);
            panel.Children.Insert(index, view);
        }
        return next;
    }
    private void Send(Record record, string kind, JsonNode? value, bool input)
    {
        if (!active || !record.Mounted || record.Updating || record.Node.Props.OptBoolean("disabled") || record.View is Control { IsEnabled: false }) return;
        if (record.Node.Handler(kind).Length == 0) return;
        var sequence = dispatch(record.Node, kind, value, input);
        if (sequence > 0) record.Pending = sequence;
    }
    private Record Create(InterfaceNode node)
    {
        FrameworkElement view;
        Panel? children = null;
        switch (node.Tag)
        {
            case "vstack": case "hstack": case "form": case "list": case "section": case "chartplot":
                view = children = new StackPanel { Orientation = node.Tag == "hstack" ? Orientation.Horizontal : Orientation.Vertical }; break;
            case "zstack": case "grid": view = children = new Grid(); break;
            case "scrollview":
                children = new StackPanel();
                view = new ScrollViewer { Content = children, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
                break;
            case "button": view = new Button(); break;
            case "textfield": case "textarea": view = new TextBox { AcceptsReturn = node.Tag == "textarea", TextWrapping = node.Tag == "textarea" ? TextWrapping.Wrap : TextWrapping.NoWrap }; break;
            case "toggle": view = new ToggleSwitch(); break;
            case "checkbox": view = new CheckBox(); break;
            case "slider": view = new Slider(); break;
            case "select": view = new ComboBox(); break;
            case "image": view = new Image { MaxWidth = 480, MaxHeight = 320, Stretch = Microsoft.UI.Xaml.Media.Stretch.Uniform }; break;
            case "datepicker": view = new CalendarDatePicker(); break;
            case "timepicker": view = new TimePicker(); break;
            case "progress": view = new ProgressBar(); break;
            case "divider": view = new Border { Height = 1, Opacity = .35, Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Gray) }; break;
            case "spacer": view = new Border { MinHeight = 8, MinWidth = 8 }; break;
            default: view = new TextBlock { TextWrapping = TextWrapping.Wrap }; break;
        }
        var record = new Record(view, node) { Children = children };
        switch (view)
        {
            case Button button: button.Click += (_, _) => Send(record, "onClick", null, false); break;
            case TextBox text:
                text.TextChanged += (_, _) => Send(record, record.Handler, JsonValue.Create(text.Text), true);
                text.KeyDown += (_, args) => {
                    if (record.Node.Tag == "textfield" && args.Key == Windows.System.VirtualKey.Enter && record.Node.Handler("onSubmit").Length > 0) {
                        Send(record, "onSubmit", JsonValue.Create(text.Text), false); args.Handled = true;
                    }
                };
                text.LostFocus += (_, _) =>
                {
                    if (record.Mounted && frame is not null && record.Pending == 0)
                        Configure(record, record.Node, active);
                };
                break;
            case ToggleSwitch toggle: toggle.Toggled += (_, _) => Send(record, record.Node.Handler("onChange").Length > 0 ? "onChange" : "onInput", JsonValue.Create(toggle.IsOn), true); break;
            case CheckBox check:
                check.Checked += (_, _) => Send(record, record.Node.Handler("onChange").Length > 0 ? "onChange" : "onInput", JsonValue.Create(true), true);
                check.Unchecked += (_, _) => Send(record, record.Node.Handler("onChange").Length > 0 ? "onChange" : "onInput", JsonValue.Create(false), true);
                break;
            case Slider slider: slider.ValueChanged += (_, args) => Send(record, record.Handler, JsonValue.Create(args.NewValue), true); break;
            case CalendarDatePicker date:
                date.DateChanged += (_, args) => {
                    if (args.NewDate is { } selected && TryDate(record.Node, out var original)) {
                        var local = DateTime.SpecifyKind(selected.Date + original.LocalDateTime.TimeOfDay, DateTimeKind.Local);
                        Send(record, "onChange", JsonValue.Create(new DateTimeOffset(local).ToString("O")), true);
                    }
                }; break;
            case TimePicker time:
                time.SelectedTimeChanged += (_, args) => {
                    if (args.NewTime is { } selected && TryDate(record.Node, out var original)) {
                        var local = DateTime.SpecifyKind(original.LocalDateTime.Date + selected, DateTimeKind.Local);
                        Send(record, "onChange", JsonValue.Create(new DateTimeOffset(local).ToString("O")), true);
                    }
                }; break;
            case ComboBox combo:
                combo.SelectionChanged += (_, _) =>
                {
                    if (combo.SelectedItem is ComboBoxItem { IsEnabled: true } option && option.Tag is string value &&
                        record.Node.Children.Any(child => child.Tag == "option" && !child.Props.OptBoolean("disabled") && child.Props.OptString("value") == value))
                        Send(record, record.Node.Handler("onChange").Length > 0 ? "onChange" : "onInput", JsonValue.Create(value), true);
                };
                break;
        }
        return record;
    }
    private async Task LoadImageAsync(Record record, Image image, string path, int version, Func<string, byte[]?> reader)
    {
        try
        {
            var bytes = await Task.Run(() => reader(path));
            if (bytes is null || bytes.Length > 2 * 1024 * 1024 || !record.Mounted || record.ImageVersion != version) return;
            using var stream = new InMemoryRandomAccessStream();
            using (var writer = new DataWriter(stream)) {
                writer.WriteBytes(bytes); await writer.StoreAsync(); writer.DetachStream();
            }
            stream.Seek(0);
            var decoder = await BitmapDecoder.CreateAsync(stream);
            if (decoder.DecoderInformation.CodecId != BitmapDecoder.PngDecoderId && decoder.DecoderInformation.CodecId != BitmapDecoder.JpegDecoderId) return;
            if (decoder.FrameCount != 1 || decoder.PixelWidth is < 1 or > 4096 || decoder.PixelHeight is < 1 or > 4096) return;
            var ratio = Math.Min(1.0, 1024.0 / Math.Max(decoder.PixelWidth, decoder.PixelHeight));
            var transform = new BitmapTransform {
                ScaledWidth = Math.Max(1u, (uint)(decoder.PixelWidth * ratio)),
                ScaledHeight = Math.Max(1u, (uint)(decoder.PixelHeight * ratio))
            };
            using var bitmap = await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied, transform, ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage);
            if (!record.Mounted || record.ImageVersion != version) return;
            var source = new SoftwareBitmapSource();
            await source.SetBitmapAsync(bitmap);
            if (record.Mounted && record.ImageVersion == version) image.Source = source;
        }
        catch (Exception) { /* An unreadable image must not take down the interface. */ }
    }
    private static bool TryDate(InterfaceNode node, out DateTimeOffset value) => DateTimeOffset.TryParse(node.Props.OptString("value"), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out value);
    private static double Number(JsonObject props, string key, double fallback, double min, double max)
    {
        var value = props.OptDouble(key, fallback);
        return Math.Clamp(double.IsFinite(value) ? value : fallback, min, max);
    }
    private void Configure(Record record, InterfaceNode node, bool parentEnabled)
    {
        var previous = record.Node;
        // A changed handler token means the previous interactive mount was invalidated.
        var handlerChanged = previous.Handler("onInput") != node.Handler("onInput") || previous.Handler("onChange") != node.Handler("onChange");
        if (handlerChanged) record.Pending = 0;
        record.Node = node;
        var props = node.Props;
        var enabled = parentEnabled && !props.OptBoolean("disabled");
        var inputToken = node.Handler(record.Handler);
        var matchesAck = frame?.AckId is { } id && (record.View is TextBox
            ? inputToken.Length > 0 && id == inputToken
            : node.Events.Any(x => x.Value?.AsText() == id));
        var ack = matchesAck ? frame!.AckSequence : 0;
        var acknowledged = record.Pending > 0 && ack >= record.Pending;
        if (record.Pending > 0 && (acknowledged || completed >= record.Pending)) record.Pending = 0;
        record.Updating = true;
        try
        {
            var view = record.View;
            view.Margin = new Thickness(Number(props, "padding", 0, 0, 128));
            view.HorizontalAlignment = props.OptString("frame") == "max" ? HorizontalAlignment.Stretch : HorizontalAlignment.Left;
            if (view is Control control)
            {
                control.IsEnabled = enabled;
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(control, props.OptString("accessibilityLabel", node.Text));
            }
            if (record.Children is StackPanel stack) stack.Spacing = Number(props, "spacing", 0, 0, 128);
            if (record.Children is { } panel) record.Records = Reconcile(panel, record.Records, node.Children, enabled);
            if (node.Tag == "grid" && record.Children is Grid grid) {
                var columns = (int)Number(props, "columns", 2, 1, 8);
                var rows = (grid.Children.Count + columns - 1) / columns;
                if (grid.ColumnDefinitions.Count != columns) {
                    grid.ColumnDefinitions.Clear();
                    for (int i = 0; i < columns; i++) grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                }
                if (grid.RowDefinitions.Count != rows) {
                    grid.RowDefinitions.Clear();
                    for (int i = 0; i < rows; i++) grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                }
                grid.ColumnSpacing = grid.RowSpacing = Number(props, "spacing", 8, 0, 64);
                for (int i = 0; i < grid.Children.Count; i++) { Grid.SetColumn(grid.Children[i], i % columns); Grid.SetRow(grid.Children[i], i / columns); }
            }
            switch (view)
            {
                case TextBlock text:
                    text.Text = node.Tag is "text" or "#text" or "label" or "date" ? node.Text : "Unsupported interface component: " + node.Tag;
                    if (node.Tag == "date" && DateTimeOffset.TryParse(props.OptString("value"), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out var displayDate)) text.Text = displayDate.ToLocalTime().ToString("d");
                    text.FontSize = props.OptString("font") switch { "title" => 24, "headline" => 18, "caption" => 12, _ => 14 };
                    text.FontWeight = props.OptString("fontWeight") == "bold" ? Microsoft.UI.Text.FontWeights.Bold : Microsoft.UI.Text.FontWeights.Normal;
                    break;
                case Button button: button.Content = node.Text; button.IsEnabled = enabled && node.Handler("onClick").Length > 0; break;
                case TextBox field:
                    field.PlaceholderText = props.OptString("placeholder");
                    // Never overwrite an unacknowledged edit. A matching
                    // acknowledgement (or revoked handler) may synchronize
                    // the controlled value even while the text box is focused.
                    field.IsEnabled = enabled && inputToken.Length > 0;
                    if (record.Pending == 0 && (handlerChanged || acknowledged || field.FocusState == FocusState.Unfocused) && field.Text != props.OptString("value"))
                    {
                        var start = field.SelectionStart;
                        var length = field.SelectionLength;
                        field.Text = props.OptString("value");
                        if (field.FocusState != FocusState.Unfocused)
                        {
                            start = Math.Clamp(start, 0, field.Text.Length);
                            field.Select(start, Math.Clamp(length, 0, field.Text.Length - start));
                        }
                    }
                    break;
                case ToggleSwitch toggle:
                    toggle.Header = node.Text;
                    if (record.Pending == 0) toggle.IsOn = props.OptBoolean("checked", props.OptBoolean("value"));
                    break;
                case CheckBox check:
                    check.Content = node.Text;
                    if (record.Pending == 0) check.IsChecked = props.OptBoolean("checked", props.OptBoolean("value"));
                    break;
                case Slider slider:
                    var low = Number(props, "min", 0, -1000000, 999999);
                    var high = Number(props, "max", 100, low + 1, 1000000);
                    slider.Minimum = Math.Min(slider.Minimum, low);
                    slider.Maximum = high; slider.Minimum = low;
                    slider.StepFrequency = Number(props, "step", 1, .00001, high - low);
                    if (record.Pending == 0) slider.Value = Number(props, "value", low, low, high);
                    break;
                case ComboBox combo:
                    var options = node.Children.Where(child => child.Tag == "option").Select(child => (Label: child.Text, Value: child.Props.OptString("value"), Enabled: !child.Props.OptBoolean("disabled"))).ToArray();
                    combo.IsEnabled = enabled && (node.Handler("onChange").Length > 0 || node.Handler("onInput").Length > 0);
                    var same = combo.Items.Count == options.Length && options.Select((option, index) => combo.Items[index] is ComboBoxItem item && Equals(item.Content, option.Label) && Equals(item.Tag, option.Value) && item.IsEnabled == option.Enabled).All(x => x);
                    if (!same)
                    {
                        combo.Items.Clear();
                        foreach (var option in options) combo.Items.Add(new ComboBoxItem { Content = option.Label, Tag = option.Value, IsEnabled = option.Enabled });
                    }
                    if (record.Pending == 0) combo.SelectedIndex = Array.FindIndex(options, option => option.Value == props.OptString("value"));
                    break;
                case Image image:
                    Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(image, props.OptString("accessibilityLabel"));
                    var imagePath = props.OptString("src");
                    if (record.ImagePath != imagePath) {
                        record.ImagePath = imagePath; image.Source = null;
                        var version = ++record.ImageVersion;
                        if (ReadImage is { } reader) _ = LoadImageAsync(record, image, imagePath, version, reader);
                    }
                    break;
                case CalendarDatePicker date:
                    date.Header = props.OptString("title");
                    if (record.Pending == 0) date.Date = TryDate(node, out var day) ? day.ToLocalTime() : null;
                    date.IsEnabled = enabled && node.Handler("onChange").Length > 0 && TryDate(node, out _); break;
                case TimePicker time:
                    time.Header = props.OptString("title");
                    if (record.Pending == 0) time.SelectedTime = TryDate(node, out var instant) ? instant.LocalDateTime.TimeOfDay : null;
                    time.IsEnabled = enabled && node.Handler("onChange").Length > 0 && TryDate(node, out _); break;
                case ProgressBar progress: progress.Minimum = 0; progress.Maximum = 1; progress.Value = Number(props, "value", 0, 0, 1); break;
            }
        }
        finally { record.Updating = false; }
    }
}
