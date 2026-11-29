using System.Text;
using System.Text.Json;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;
using ScriptWidget.Core;
using ScriptWidget.Core.Hosting;
using ScriptWidget.Core.Packages;
using ScriptWidget.Studio.Services;

namespace ScriptWidget.Studio.Pages;

/// <summary>App-only offline host; it does not expose WebView2 host objects or native data.
/// The package is re-resolved by the installation ID, never a manifest-supplied ID.</summary>
public sealed class InterfaceWindow : Window
{
    private static readonly Dictionary<string, InterfaceWindow> Windows = new(StringComparer.Ordinal);
    private readonly string installation;
    private readonly Grid root = new();
    private readonly TextBlock status = new() { Text = "Opening interface…", TextWrapping = TextWrapping.Wrap };
    private readonly StackPanel recovery = new() { Spacing = 10, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 560 };
    private readonly Button restart = new() { Content = "Restart" };
    private readonly Button exit = new() { Content = "Back to Widgets", HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(12) };
    private WebView2? web;
    private CancellationTokenSource? loading;
    private bool closed;

    public static void Open(string installation)
    {
        if (Windows.TryGetValue(installation, out var existing)) { existing.Activate(); return; }
        var window = new InterfaceWindow(installation);
        Windows[installation] = window;
        window.Activate();
        _ = window.LoadAsync();
    }

    private InterfaceWindow(string installation)
    {
        this.installation = installation;
        Title = "ScriptWidget";
        AppWindow.Resize(new global::Windows.Graphics.SizeInt32(900, 680));
        recovery.Children.Add(status);
        recovery.Children.Add(restart);
        root.Children.Add(recovery);
        root.Children.Add(exit);
        Content = root;
        restart.Click += (_, _) => _ = LoadAsync();
        exit.Click += (_, _) => Close();
        Closed += (_, _) =>
        {
            closed = true;
            loading?.Cancel();
            ReleaseWebView();
            Windows.Remove(installation);
        };
    }

    private sealed record Snapshot(string Title, bool FullScreen, string Html, string Babel,
        Dictionary<string, string> Files, Dictionary<string, string> Resources);

    private static readonly HashSet<string> TextExtensions = new(StringComparer.OrdinalIgnoreCase) { ".js", ".jsx", ".mjs", ".json", ".txt", ".md", ".csv", ".html", ".htm", ".css", ".svg" };
    private static readonly Dictionary<string, string> Media = new(StringComparer.OrdinalIgnoreCase)
    {
        [".png"]="image/png", [".jpg"]="image/jpeg", [".jpeg"]="image/jpeg", [".gif"]="image/gif", [".webp"]="image/webp",
        [".woff"]="font/woff", [".woff2"]="font/woff2", [".ttf"]="font/ttf", [".otf"]="font/otf"
    };

    private async Task<Snapshot> CaptureAsync(CancellationToken token)
    {
        return await AppServices.WithRuntime(runtime =>
        {
            token.ThrowIfCancellationRequested();
            var item = AppServices.Library.FindByInstallation(installation);
            if (item?.HasInterface != true) throw new InvalidOperationException("The widget interface is disabled or no longer installed.");
            runtime.ValidatePackage(item.Files);
            var disk = new DiskPackageFiles(item.Directory);
            var files = new Dictionary<string,string>(StringComparer.Ordinal);
            var resources = new Dictionary<string,string>(StringComparer.Ordinal);
            var utf8 = new UTF8Encoding(false,true);
            long total = 0;
            foreach(var path in disk.Paths())
            {
                token.ThrowIfCancellationRequested();
                if(path.Split('/').Any(part => part.StartsWith('.') || part.Equals("__build",StringComparison.OrdinalIgnoreCase) || part.Equals("__compiled",StringComparison.OrdinalIgnoreCase))) continue;
                var ext = Path.GetExtension(path);
                if(!TextExtensions.Contains(ext) && !Media.ContainsKey(ext)) continue;
                var bytes = disk.ReadBytes(path) ?? throw new IOException($"Unavailable resource: {path}");
                total += bytes.Length;
                if(bytes.Length > 2*1024*1024 || total > 8*1024*1024) throw new IOException("Interface resources exceed the size budget.");
                if(TextExtensions.Contains(ext)) files[path]=utf8.GetString(bytes);
                else resources[path]=$"data:{Media[ext]};base64,{Convert.ToBase64String(bytes)}";
            }
            if(!files.ContainsKey("app.jsx") || !files.ContainsKey("widget.json")) throw new IOException("Required interface files are missing.");
            var current = AppServices.Library.FindByInstallation(installation);
            if(current?.Directory != item.Directory || current.Manifest?.ToJsonString() != item.Manifest?.ToJsonString()) throw new IOException("The package changed while opening it.");
            return new Snapshot(item.DisplayName,item.Manifest.OptObject("interface")?.OptString("presentation")=="fullscreen",
                File.ReadAllText(Path.Combine(AppContext.BaseDirectory,"interface-host.html"),utf8),
                File.ReadAllText(Path.Combine(AppContext.BaseDirectory,"assets","scriptwidget","core.js"),utf8),files,resources);
        });
    }

    private void ReleaseWebView()
    {
        if(web is not { } old) return;
        web=null;
        root.Children.Remove(old);
        old.Close();
    }

    private async Task LoadAsync()
    {
        loading?.Cancel();
        loading?.Dispose();
        var cancellation = loading = new CancellationTokenSource();
        var token = cancellation.Token;
        ReleaseWebView();
        recovery.Visibility = Visibility.Visible;
        status.Text="Opening interface…";
        restart.IsEnabled=false;
        try
        {
            var data=await CaptureAsync(token);
            token.ThrowIfCancellationRequested();
            if(closed)return;
            Title=data.Title;
            var view=new WebView2();
            web=view;root.Children.Insert(0,view);
            await view.EnsureCoreWebView2Async();
            token.ThrowIfCancellationRequested();
            if(closed||web!=view)return;
            var core=view.CoreWebView2;
            core.Settings.AreDevToolsEnabled=false;
            core.Settings.IsWebMessageEnabled=false;
            core.Settings.AreHostObjectsAllowed=false;
            core.Settings.IsPasswordAutosaveEnabled=false;
            core.Settings.IsGeneralAutofillEnabled=false;
            core.Settings.IsStatusBarEnabled=false;
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            static bool Local(string uri) => uri.StartsWith("about:",StringComparison.Ordinal) || uri.StartsWith("blob:",StringComparison.Ordinal) || uri.StartsWith("data:",StringComparison.Ordinal);
            bool launched=false;
            core.NavigationStarting += (_,args) => { if(launched || args.Uri!="about:blank")args.Cancel=true; };
            core.FrameNavigationStarting += (_,args) => { if(!Local(args.Uri))args.Cancel=true; };
            core.WebResourceRequested += (_,args) => { if(!Local(args.Request.Uri))args.Response=core.Environment.CreateWebResourceResponse(null,403,"Forbidden",""); };
            core.NewWindowRequested += (_,args) => args.Handled=true;
            core.PermissionRequested += (_,args) => args.State=CoreWebView2PermissionState.Deny;
            core.DownloadStarting += (_,args) => args.Cancel=true;
            core.ProcessFailed += (_,_) => { if(!closed&&web==view){status.Text="Interface process stopped. Restart to recover.";recovery.Visibility=Visibility.Visible;restart.IsEnabled=true;} };
            var navigated = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            core.NavigationCompleted += (_,args) => navigated.TrySetResult(args.IsSuccess);
            core.NavigateToString(data.Html);
            if(!await navigated.Task.WaitAsync(TimeSpan.FromSeconds(15),token))throw new IOException("Interface host could not load.");
            launched=true;
            string Encode<T>(T value)=>JsonSerializer.Serialize(value);
            var launch = $"window.__swLaunchInterface({Encode(data.Files)},{Encode(data.Babel)},{{\"path\":\"/\",\"params\":{{}}}},{Encode(data.Resources)}).then(value=>window.__swLaunchResult=value).catch(()=>window.__swLaunchResult=false);";
            await view.ExecuteScriptAsync(launch);
            var deadline=DateTime.UtcNow.AddSeconds(45);
            while(DateTime.UtcNow<deadline)
            {
                token.ThrowIfCancellationRequested();
                var state=await view.ExecuteScriptAsync("window.__swLaunchResult");
                if(state=="true"){recovery.Visibility=Visibility.Collapsed;if(data.FullScreen)AppWindow.SetPresenter(AppWindowPresenterKind.FullScreen);return;}
                if(state=="false")throw new IOException("The interface could not start. Check app.jsx.");
                await Task.Delay(100,token);
            }
            throw new TimeoutException("The interface did not start.");
        }
        catch(OperationCanceledException) when(token.IsCancellationRequested){}
        catch(Exception error)
        {
            if(!closed&&loading==cancellation){ReleaseWebView();status.Text=error.Message;recovery.Visibility=Visibility.Visible;restart.IsEnabled=true;}
        }
    }
}
