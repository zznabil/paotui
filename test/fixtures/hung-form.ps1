param([string]$Title, [string]$StateFile, [int]$DelayMs = 4000, [int]$HangMs = 20000)
# Owned, non-activating WinForms fixture whose UI thread stops answering by itself:
# after DelayMs it blocks for HangMs, then recovers. Its accessibility provider and
# window messages wedge meanwhile. No input is needed to trigger it.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'public class PaotuiHungForm : System.Windows.Forms.Form { protected override bool ShowWithoutActivation { get { return true; } } protected override System.Windows.Forms.CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000; return p; } } }'
$form = [PaotuiHungForm]::new()
$form.Text = $Title
$form.ClientSize = [Drawing.Size]::new(320, 160)
$script:actions = 0
$script:phase = 'ready'
$label = [Windows.Forms.Label]::new()
$label.SetBounds(10, 100, 300, 30)
$form.Controls.Add($label)
function Update-State {
    $label.Text = "Actions $script:actions"
    [IO.File]::WriteAllText($StateFile, "$script:phase Actions $script:actions")
}
$button = [Windows.Forms.Button]::new()
$button.Text = 'Local action'
$button.SetBounds(10, 10, 180, 28)
$button.Add_Click({ $script:actions++; Update-State })
$form.Controls.Add($button)
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = [Math]::Max(1, $DelayMs)
$timer.Add_Tick({
    $timer.Stop()
    $script:phase = 'hung'
    Update-State
    [Threading.Thread]::Sleep($HangMs)
    $script:phase = 'awake'
    Update-State
})
$form.Add_Shown({ $timer.Start() })
Update-State
try { [Windows.Forms.Application]::Run($form) }
finally { $form.Dispose() }
