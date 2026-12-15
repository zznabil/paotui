param([string]$Title, [string]$Page, [string]$Profile, [string]$Sdk,
    [switch]$Composition, [switch]$CompileOnly, [switch]$NoActivate)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$env:Path = (Join-Path $Sdk 'runtimes/win-x64/native') + ';' + $env:Path
Add-Type -Path (Join-Path $Sdk 'lib/net462/Microsoft.Web.WebView2.Core.dll')
if ($Composition) {
    Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml
    $core = Join-Path $Sdk 'lib/net462/Microsoft.Web.WebView2.Core.dll'
    $wpf = Join-Path $Sdk 'lib/net462/Microsoft.Web.WebView2.Wpf.dll'
    Add-Type -Path $wpf
    $references = @('System.dll', 'System.Core.dll', $core, $wpf,
        [Windows.Window].Assembly.Location, [Windows.Media.Visual].Assembly.Location,
        [Windows.Threading.Dispatcher].Assembly.Location, [System.Xaml.XamlReader].Assembly.Location,
        [Windows.Forms.Form].Assembly.Location, [Drawing.Size].Assembly.Location)
    Add-Type -Path (Join-Path $PSScriptRoot 'scorecard-composition-webview2.cs') -ReferencedAssemblies $references
    if (!$CompileOnly) { [Scorecard.CompositionHost]::Run($Title, $Page, $Profile, (Join-Path $PSScriptRoot 'scorecard-form.ps1')) }
    return
}
if ($CompileOnly) { return }
Add-Type -Path (Join-Path $Sdk 'lib/net462/Microsoft.Web.WebView2.WinForms.dll')

if ($NoActivate) {
    Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'public class PaotuiQuietForm : System.Windows.Forms.Form { protected override bool ShowWithoutActivation { get { return true; } } }'
    $form = [PaotuiQuietForm]::new()
} else {
    $form = [Windows.Forms.Form]::new()
}
$form.Text = $Title
$form.StartPosition = 'Manual'
$form.Location = [Drawing.Point]::new(30, 30)
$form.ClientSize = [Drawing.Size]::new(620, 360)
$web = [Microsoft.Web.WebView2.WinForms.WebView2]::new()
$settings = [Microsoft.Web.WebView2.WinForms.CoreWebView2CreationProperties]::new()
$settings.UserDataFolder = $Profile
$settings.AdditionalBrowserArguments = '--force-renderer-accessibility --enable-features=UiaProvider --disable-renderer-backgrounding --disable-backgrounding-occluded-windows'
$web.CreationProperties = $settings
$web.Dock = 'Fill'
$form.Controls.Add($web)
$web.Source = [Uri]::new($Page)
try { [Windows.Forms.Application]::Run($form) }
finally { $form.Dispose() }
