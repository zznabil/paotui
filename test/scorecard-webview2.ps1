param([string]$Title, [string]$Page, [string]$Profile, [string]$Sdk,
    [switch]$Composition, [switch]$CompileOnly, [switch]$NoActivate, [string]$ReadyFile, [string]$ControlFile, [string]$StateFile)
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
if ($ReadyFile) {
    $form.ClientSize = [Drawing.Size]::new(620, 410)
    $form.Padding = [Windows.Forms.Padding]::new(0, 45, 0, 0)
    $ready = [Windows.Forms.Button]::new()
    $ready.Text = 'Begin approved Paotui validation; then leave input untouched'
    $ready.SetBounds(5, 5, 605, 35)
    $ready.Add_Click({
        [IO.File]::WriteAllText($ReadyFile, 'started')
        $ready.Text = 'Tests start after five seconds quiet; do not use mouse or keyboard'
        $ready.Enabled = $false
    })
    $form.Controls.Add($ready)
    $ready.BringToFront()
}
$web.Source = [Uri]::new($Page)
if ($StateFile) {
    $web.Add_CoreWebView2InitializationCompleted({
        $web.CoreWebView2.add_WebMessageReceived({ param($sender,$eventArgs)
            if ($eventArgs.Source.StartsWith('file:')) {
                $body = $eventArgs.WebMessageAsJson
                # Key counters belong to the executable probe, never the canvas state channel.
                if ($body -notmatch '"type"\s*:\s*"key-count"') { [IO.File]::WriteAllText($StateFile, $body) }
            }
        })
    })
}
if ($ControlFile -and $ReadyFile) {
    $cueTimer = [Windows.Forms.Timer]::new(); $cueTimer.Interval = 50
    $cueTimer.Add_Tick({ if ([IO.File]::Exists($ControlFile)) { $ready.Text = [IO.File]::ReadAllText($ControlFile) } })
    $cueTimer.Start()
}
try { [Windows.Forms.Application]::Run($form) }
finally { if($cueTimer){$cueTimer.Dispose()}; $form.Dispose() }
