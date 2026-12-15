param([string]$Title, [string]$StateFile)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'public class PaotuiBackgroundForm : System.Windows.Forms.Form { protected override bool ShowWithoutActivation { get { return true; } } protected override System.Windows.Forms.CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000; return p; } } }'
$form = [PaotuiBackgroundForm]::new()
$form.Text = $Title
$form.ClientSize = [Drawing.Size]::new(400, 240)
$script:actions = 0
$script:sends = 0
$label = [Windows.Forms.Label]::new()
$label.SetBounds(10, 180, 380, 30)
$form.Controls.Add($label)
function Update-State {
    $label.Text = "Actions $script:actions Sends $script:sends"
    [IO.File]::WriteAllText($StateFile, $label.Text)
}
foreach ($name in @('Local action', 'Send', 'Disabled action', 'Duplicate', 'Duplicate')) {
    $button = [Windows.Forms.Button]::new()
    $button.Text = $name
    $button.SetBounds(10, 10 + 32 * $form.Controls.Count, 180, 28)
    if ($name -eq 'Disabled action') { $button.Enabled = $false }
    if ($name -eq 'Local action') { $button.Add_Click({ $script:actions++; Update-State }) }
    if ($name -eq 'Send') { $button.Add_Click({ $script:sends++; Update-State }) } # Local counter only; no network or messages.
    $form.Controls.Add($button)
}
Update-State
try { [Windows.Forms.Application]::Run($form) }
finally { $form.Dispose() }
