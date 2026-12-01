using System.Text.Json.Nodes;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Windows.Foundation;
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
        public Func<string, byte[]?>? ImageReader;
        public Image? ImageView;
        public TextBlock? ImageStatus;
        public string? PlotKey;
        public string? SelectionPresentation;
        public string? SelectionKey;
        public ContentDialog? Dialog;
        public bool ModalFailed;
        public bool ParentEnabled;
        public int ImageVersion;
        public bool Mounted = true, Updating;
        public string Handler => Node.Handler("onInput").Length > 0 ? "onInput" : "onChange";
    }
    private List<Record> records = [];
    private InterfaceFrame? frame;
    private int completed;
    private bool active;
    private Record? presentingModal;
    private bool hidingModal, modalScheduled;
    public Func<string, byte[]?>? ReadImage { get; set; }
    public void Clear()
    {
        foreach (var record in records) Unmount(record);
        records.Clear(); root.Children.Clear(); frame = null; completed = 0; ReadImage = null;
        active = false;
        RefreshModal();
    }
    public void Apply(InterfaceFrame next, int completedSequence, bool enabled)
    {
        if (frame is not null && next.Revision < frame.Revision) return;
        frame = next; completed = completedSequence; active = enabled;
        records = Reconcile(root, records, next.Nodes, enabled);
        RefreshModal();
    }
    public void SetActive(bool enabled)
    {
        active = enabled;
        if (frame is not null) records = Reconcile(root, records, frame.Nodes, enabled);
        RefreshModal();
    }
    private static Record? FindModal(IEnumerable<Record> nodes)
    {
        foreach (var record in nodes)
        {
            if (record.Mounted && record.Dialog is not null && !record.ModalFailed) return record;
            if (FindModal(record.Records) is { } child) return child;
        }
        return null;
    }

    private void RefreshModal()
    {
        var desired = active ? FindModal(records) : null;
        if (presentingModal is { } current)
        {
            if (!ReferenceEquals(desired, current) && !hidingModal)
            {
                hidingModal = true;
                current.Dialog?.Hide();
            }
            return;
        }
        if (desired is null || modalScheduled) return;
        // Show only after reconciliation has finished and XamlRoot is ready.
        modalScheduled = true;
        if (!root.DispatcherQueue.TryEnqueue(() =>
        {
            modalScheduled = false;
            _ = PresentModalAsync();
        })) modalScheduled = false;
    }

    private async Task PresentModalAsync()
    {
        if (!active || presentingModal is not null || root.XamlRoot is null ||
            FindModal(records) is not { Dialog: { } dialog } record) return;
        presentingModal = record;
        hidingModal = false;
        try
        {
            dialog.XamlRoot = root.XamlRoot;
            await dialog.ShowAsync();
        }
        catch (Exception)
        {
            // A platform presentation failure must not cause a retry loop.
            record.ModalFailed = true;
            if (record.View is Border placeholder && record.Mounted)
            {
                placeholder.Visibility = Visibility.Visible;
                placeholder.Child = new TextBlock { Text = "Native dialog unavailable. Close and reopen the interface.", TextWrapping = TextWrapping.Wrap };
            }
        }
        finally
        {
            presentingModal = null;
            hidingModal = false;
            RefreshModal();
        }
    }

    private static void Unmount(Record record)
    {
        record.Mounted = false; record.ImageVersion++;
        if (record.ImageView is { } image) image.Source = null;
        record.ImageReader = null;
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
            else if (node.Tag == "select" && record.SelectionPresentation != SelectionPresentation(node))
            {
                // Switching presentation changes the native control class.
                Unmount(record); panel.Children.Remove(record.View);
                record = Create(node);
            }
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
        if (!active || !record.Mounted || record.Updating || !record.ParentEnabled || record.Node.Props.OptBoolean("disabled") || record.View is Control { IsEnabled: false }) return;
        if (record.Node.Handler(kind).Length == 0) return;
        var sequence = dispatch(record.Node, kind, value, input);
        if (sequence > 0) record.Pending = sequence;
    }
    private static string SelectionPresentation(InterfaceNode node) => node.Props.OptString("presentation") switch
    {
        "tabs" => "tabs", "sidebar" => "sidebar", _ => "dropdown"
    };

    private Record Create(InterfaceNode node)
    {
        FrameworkElement view;
        Panel? children = null;
        switch (node.Tag)
        {
            case "vstack": case "hstack": case "form": case "list": case "section":
                view = children = new StackPanel { Orientation = node.Tag == "hstack" ? Orientation.Horizontal : Orientation.Vertical }; break;
            case "zstack": case "grid": view = children = new Grid(); break;
            case "chartplot": view = new Border(); break;
            case "dialog": case "sheet":
                children = new StackPanel { Spacing = 8 };
                // The placeholder has no layout footprint. Its children live
                // in the real WinUI modal rather than the background tree.
                view = new Border { Visibility = Visibility.Collapsed };
                break;
            case "scrollview":
                children = new StackPanel();
                view = new ScrollViewer { Content = children, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
                break;
            case "button": view = new Button(); break;
            case "textfield": case "textarea": view = new TextBox { AcceptsReturn = node.Tag == "textarea", TextWrapping = node.Tag == "textarea" ? TextWrapping.Wrap : TextWrapping.NoWrap }; break;
            case "toggle": view = new ToggleSwitch(); break;
            case "checkbox": view = new CheckBox(); break;
            case "slider": view = new Slider(); break;
            case "select":
                view = SelectionPresentation(node) switch
                {
                    "tabs" => new ScrollViewer { Content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 },
                        HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled },
                    "sidebar" => new StackPanel { Orientation = Orientation.Vertical, Spacing = 4, MinWidth = 100, MaxWidth = 220 },
                    _ => new ComboBox()
                };
                break;
            case "image": view = new Grid { MaxWidth = 480, MaxHeight = 320 }; break;
            case "datepicker": view = new CalendarDatePicker(); break;
            case "timepicker": view = new TimePicker(); break;
            case "progress": view = new Border(); break;
            case "divider": view = new Border { Height = 1, Opacity = .35, Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Gray) }; break;
            case "spacer": view = new Border { MinHeight = 8, MinWidth = 8 }; break;
            default: view = new TextBlock { TextWrapping = TextWrapping.Wrap }; break;
        }
        var record = new Record(view, node) { Children = children,
            SelectionPresentation = node.Tag == "select" ? SelectionPresentation(node) : null };
        if (node.Tag == "image" && view is Grid imagePanel)
        {
            record.ImageView = new Image { MaxWidth = 480, MaxHeight = 320, Stretch = Stretch.Uniform };
            record.ImageStatus = new TextBlock { Text = "Loading image…", TextWrapping = TextWrapping.Wrap,
                HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
            imagePanel.Children.Add(record.ImageView);
            imagePanel.Children.Add(record.ImageStatus);
        }
        if (node.Tag is "dialog" or "sheet")
        {
            var dialog = new ContentDialog
            {
                FullSizeDesired = node.Tag == "sheet",
                Content = new ScrollViewer { Content = children, MaxHeight = 560, VerticalScrollBarVisibility = ScrollBarVisibility.Auto }
            };
            record.Dialog = dialog;
            dialog.Closing += (_, args) =>
            {
                if (hidingModal || !record.Mounted || !active) return;
                // JS owns open state. A close request is a data event; the
                // dialog disappears only after the script removes its node.
                args.Cancel = true;
                if (!record.Updating && record.ParentEnabled && record.Node.Handler("onChange").Length > 0)
                    Send(record, "onChange", JsonValue.Create(false), false);
            };
        }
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
                        Configure(record, record.Node, record.ParentEnabled);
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
        var success = false;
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
            if (record.Mounted && record.ImageVersion == version)
            {
                image.Source = source;
                success = true;
            }
        }
        catch (Exception) { /* An unreadable image must not take down the interface. */ }
        finally
        {
            if (record.Mounted && record.ImageVersion == version && record.ImageStatus is { } status)
            {
                status.Text = success ? "" : "Image unavailable";
                status.Visibility = success ? Visibility.Collapsed : Visibility.Visible;
            }
        }
    }
    private static FrameworkElement BuildMeter(JsonObject props)
    {
        var value = Number(props, "value", 0, 0, 1);
        SolidColorBrush Brush(string key, Windows.UI.Color fallback)
        {
            var raw = props.OptString(key);
            if (raw.Length == 7 && raw[0] == '#' && uint.TryParse(raw[1..], System.Globalization.NumberStyles.HexNumber, null, out var rgb))
                return new SolidColorBrush(Windows.UI.Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb));
            return new SolidColorBrush(fallback);
        }
        var color = Brush("color", Microsoft.UI.Colors.SteelBlue);
        var track = Brush("trackColor", Microsoft.UI.Colors.LightGray);
        if (props.OptString("presentation") != "ring")
            return new ProgressBar { Minimum = 0, Maximum = 1, Value = value, Foreground = color, Background = track };
        var diameter = Number(props, "diameter", 72, 24, 320);
        var thickness = Number(props, "thickness", 8, 1, diameter / 2);
        var canvas = new Canvas { Width = diameter, Height = diameter };
        var circle = new Ellipse { Width = diameter - thickness, Height = diameter - thickness, Stroke = track, StrokeThickness = thickness };
        Canvas.SetLeft(circle, thickness / 2); Canvas.SetTop(circle, thickness / 2);
        canvas.Children.Add(circle);
        if (value > 0)
        {
            var line = new Polyline { Stroke = color, StrokeThickness = thickness, Points = new PointCollection() };
            var segments = Math.Max(1, (int)Math.Ceiling(128 * value));
            var radius = (diameter - thickness) / 2;
            for (int i = 0; i <= segments; i++)
            {
                var angle = -Math.PI / 2 + 2 * Math.PI * value * i / segments;
                line.Points.Add(new Point(diameter / 2 + radius * Math.Cos(angle), diameter / 2 + radius * Math.Sin(angle)));
            }
            canvas.Children.Add(line);
        }
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(canvas, props.OptString("accessibilityLabel", "Progress") + " " + Math.Round(value * 100) + "%");
        return canvas;
    }

    // Native WinUI shapes; no HTML, WebView or script-generated drawing.
    private static FrameworkElement BuildPlot(JsonObject props)
    {
        var type = props.OptString("type");
        if (props["data"] is not JsonArray data || data.Count is < 1 or > 128 ||
            type is not ("bar" or "line" or "pie"))
            return new TextBlock { Text = "Invalid chart data" };
        var points = new List<(string Label, double Value)>();
        foreach (var item in data)
        {
            if (item is not JsonObject row) return new TextBlock { Text = "Invalid chart data" };
            var label = row.OptString("label");
            var value = row.OptDouble("value", double.NaN);
            if (label.Length is < 1 or > 128 || !double.IsFinite(value) || Math.Abs(value) > 1e12 ||
                (type == "pie" && value < 0))
                return new TextBlock { Text = "Invalid chart data" };
            points.Add((label, value));
        }
        var colors = new[] { Microsoft.UI.Colors.SteelBlue, Microsoft.UI.Colors.SeaGreen,
            Microsoft.UI.Colors.DarkOrange, Microsoft.UI.Colors.MediumPurple,
            Microsoft.UI.Colors.IndianRed, Microsoft.UI.Colors.OliveDrab };
        SolidColorBrush Brush(int index) => new(colors[index % colors.Length]);
        const double width = 320, height = 180, margin = 12;
        var canvas = new Canvas { Width = width, Height = height };
        if (type == "pie")
        {
            var total = points.Sum(point => point.Value);
            if (total <= 0) return new TextBlock { Text = "Invalid chart data" };
            const double radius = 78;
            var angle = -Math.PI / 2;
            for (int i = 0; i < points.Count; i++)
            {
                var span = 2 * Math.PI * points[i].Value / total;
                if (span <= 0) continue;
                var polygon = new Polygon { Fill = Brush(i), Points = new PointCollection() };
                polygon.Points.Add(new Point(width / 2, height / 2));
                var segments = Math.Max(1, (int)Math.Ceiling(span * 32));
                for (int j = 0; j <= segments; j++)
                {
                    var a = angle + span * j / segments;
                    polygon.Points.Add(new Point(width / 2 + radius * Math.Cos(a), height / 2 + radius * Math.Sin(a)));
                }
                canvas.Children.Add(polygon);
                angle += span;
            }
        }
        else
        {
            var minimum = Math.Min(0, points.Min(point => point.Value));
            var maximum = Math.Max(0, points.Max(point => point.Value));
            if (maximum == minimum) maximum = minimum + 1;
            double Y(double value) => height - margin - (value - minimum) / (maximum - minimum) * (height - 2 * margin);
            var zero = Y(0);
            var axis = new Line { X1 = margin, X2 = width - margin, Y1 = zero, Y2 = zero,
                Stroke = new SolidColorBrush(Microsoft.UI.Colors.Gray), StrokeThickness = 1 };
            canvas.Children.Add(axis);
            var step = (width - 2 * margin) / points.Count;
            if (type == "bar")
            {
                for (int i = 0; i < points.Count; i++)
                {
                    var y = Y(points[i].Value);
                    var bar = new Rectangle { Width = Math.Max(1, step * .75), Height = Math.Abs(y - zero), Fill = Brush(i) };
                    Canvas.SetLeft(bar, margin + step * i + step * .125);
                    Canvas.SetTop(bar, Math.Min(y, zero));
                    canvas.Children.Add(bar);
                }
            }
            else
            {
                var line = new Polyline { Stroke = Brush(0), StrokeThickness = 2, Points = new PointCollection() };
                for (int i = 0; i < points.Count; i++)
                {
                    var x = margin + step * (i + .5);
                    var y = Y(points[i].Value);
                    line.Points.Add(new Point(x, y));
                    var dot = new Ellipse { Width = 4, Height = 4, Fill = Brush(0) };
                    Canvas.SetLeft(dot, x - 2); Canvas.SetTop(dot, y - 2);
                    canvas.Children.Add(dot);
                }
                canvas.Children.Insert(1, line);
            }
        }
        var layout = new StackPanel { Spacing = 4 };
        layout.Children.Add(new Viewbox { Child = canvas, MaxWidth = 480, Stretch = Stretch.Uniform });
        // A text legend preserves the exact values and screen-reader access.
        for (int i = 0; i < points.Count; i++)
        {
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
            row.Children.Add(new Rectangle { Width = 10, Height = 10, Fill = Brush(type == "line" ? 0 : i) });
            row.Children.Add(new TextBlock { Text = points[i].Label + ": " + points[i].Value.ToString("G", System.Globalization.CultureInfo.InvariantCulture), TextWrapping = TextWrapping.Wrap });
            layout.Children.Add(row);
        }
        return layout;
    }

    private void ConfigureSelectionButtons(Record record, bool enabled)
    {
        var panel = record.View is ScrollViewer scroll ? scroll.Content as StackPanel : record.View as StackPanel;
        if (panel is null) return;
        var node = record.Node;
        var kind = node.Handler("onChange").Length > 0 ? "onChange" : "onInput";
        var token = node.Handler(kind);
        var options = node.Children.Where(child => child.Tag == "option").ToArray();
        // Include the current handler in the identity: revoked handlers must
        // not survive through a previously attached native callback.
        var key = new JsonArray(JsonValue.Create(token), JsonValue.Create(kind),
            new JsonArray(options.Select(option => (JsonNode?)new JsonArray(
                JsonValue.Create(option.Text), JsonValue.Create(option.Props.OptString("value")),
                JsonValue.Create(option.Props.OptBoolean("disabled")))).ToArray())).ToJsonString();
        if (record.SelectionKey != key)
        {
            record.SelectionKey = key;
            panel.Children.Clear();
            foreach (var option in options)
            {
                var value = option.Props.OptString("value");
                var button = new ToggleButton { Content = option.Text, Tag = value };
                if (record.SelectionPresentation == "sidebar") button.HorizontalAlignment = HorizontalAlignment.Stretch;
                button.Click += (_, _) =>
                {
                    if (!panel.Children.Contains(button) || record.Node.Handler(kind) != token || token.Length == 0 ||
                        !record.Node.Children.Any(child => child.Tag == "option" &&
                            !child.Props.OptBoolean("disabled") && child.Props.OptString("value") == value)) return;
                    // The script owns selection. Suppress the native toggle
                    // until the next authoritative render arrives.
                    button.IsChecked = record.Node.Props.OptString("value") == value;
                    if (button.IsEnabled) Send(record, kind, JsonValue.Create(value), false);
                };
                panel.Children.Add(button);
            }
        }
        for (int index = 0; index < options.Length; index++)
        {
            if (panel.Children[index] is not ToggleButton button) continue;
            var option = options[index];
            button.IsEnabled = enabled && token.Length > 0 && !option.Props.OptBoolean("disabled");
            button.IsChecked = node.Props.OptString("value") == option.Props.OptString("value");
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, option.Text);
        }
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
        record.ParentEnabled = parentEnabled;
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
            if (record.Dialog is { } dialog)
            {
                dialog.Title = props.OptString("title");
                dialog.CloseButtonText = enabled && node.Handler("onChange").Length > 0 ? "Close" : "";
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
            if (record.SelectionPresentation is "tabs" or "sidebar")
                ConfigureSelectionButtons(record, enabled);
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
                case Border plot when node.Tag == "chartplot":
                    var plotKey = props.OptString("type") + ":" + props["data"]?.ToJsonString();
                    if (plotKey != record.PlotKey)
                    {
                        record.PlotKey = plotKey;
                        plot.Child = BuildPlot(props);
                    }
                    Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(plot, props.OptString("accessibilityLabel", "Chart"));
                    break;
                case Grid imagePanel when node.Tag == "image" && record.ImageView is { } image && record.ImageStatus is { } status:
                    var width = props["width"] is null ? double.NaN : Number(props, "width", 240, 1, 480);
                    var height = props["height"] is null ? double.NaN : Number(props, "height", 160, 1, 320);
                    imagePanel.Width = width; imagePanel.Height = height;
                    image.Stretch = props.OptString("fit") == "cover" && double.IsFinite(width) && double.IsFinite(height)
                        ? Stretch.UniformToFill : Stretch.Uniform;
                    Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(image, props.OptString("accessibilityLabel"));
                    var imagePath = props.OptString("src");
                    var reader = ReadImage;
                    if (record.ImagePath != imagePath || !Equals(record.ImageReader, reader)) {
                        record.ImagePath = imagePath; record.ImageReader = reader; image.Source = null;
                        var version = ++record.ImageVersion;
                        status.Text = reader is null ? "Image unavailable" : "Loading image…";
                        status.Visibility = Visibility.Visible;
                        if (reader is not null) _ = LoadImageAsync(record, image, imagePath, version, reader);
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
                case Border meter when node.Tag == "progress":
                    var meterKey = props.ToJsonString();
                    if (record.PlotKey != meterKey) { record.PlotKey = meterKey; meter.Child = BuildMeter(props); }
                    Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(meter, props.OptString("accessibilityLabel", "Progress"));
                    break;
            }
        }
        finally { record.Updating = false; }
    }
}
