param([string]$Title, [switch]$WatchClicks, [string]$KeyLog, [string]$MarkerColor, [int]$Left, [int]$Top,
    [string]$SavePath, [string]$SaveContents, [switch]$DesktopProbe, [switch]$LockOnClick,
    [string]$ProbeLog, [switch]$NoActivate)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$form = if ($NoActivate) {
    Add-Type -ReferencedAssemblies 'System.dll', 'System.Windows.Forms.dll', 'System.Drawing.dll' -TypeDefinition @'
namespace Scorecard {
    public sealed class PassiveCover : System.Windows.Forms.Form {
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override System.Windows.Forms.CreateParams CreateParams {
            get { var style = base.CreateParams; style.ExStyle |= 0x08000000; return style; } // WS_EX_NOACTIVATE
        }
        protected override void WndProc(ref System.Windows.Forms.Message message) {
            if (message.Msg == 0x21) { message.Result = new System.IntPtr(3); return; } // MA_NOACTIVATE, do not eat the click
            base.WndProc(ref message);
        }
    }
}
'@
    [Scorecard.PassiveCover]::new()
} else {
    New-Object Windows.Forms.Form
}
$form.Text = $Title
$form.ClientSize = New-Object Drawing.Size(960, 540)
$form.StartPosition = 'CenterScreen'
$form.AutoScaleMode = 'None'
$form.BackColor = [Drawing.Color]::Navy

if ($DesktopProbe) {
    $form.ClientSize = New-Object Drawing.Size(340, 100)
    $form.StartPosition = 'Manual'
    $form.Location = New-Object Drawing.Point(10, 10)
    [void]$form.ShowDialog()
    return
}

if ($MarkerColor) {
    $form.FormBorderStyle = 'None'
    $form.StartPosition = 'Manual'
    $form.Location = New-Object Drawing.Point($Left, $Top)
    $form.ClientSize = New-Object Drawing.Size(180, 120)
    $form.TopMost = $true
    $form.BackColor = [Drawing.ColorTranslator]::FromHtml($MarkerColor)
    if ($LockOnClick) {
        Add-Type -Name Foreground -Namespace Scorecard -MemberDefinition '[DllImport("user32.dll")] public static extern bool LockSetForegroundWindow(uint value);'
        $form.Add_FormClosed({ [void][Scorecard.Foreground]::LockSetForegroundWindow(2) })
    }
    if ($WatchClicks) {
        $button = New-Object Windows.Forms.Button
        $button.Text = 'Cover clicks 0'
        $button.Dock = 'Fill'
        $button.Add_Click({
            $button.Text = 'Cover clicks ' + (1 + [int]($button.Text -split ' ')[-1])
            if ($LockOnClick) {
                $locked = [Scorecard.Foreground]::LockSetForegroundWindow(1)
                [IO.File]::WriteAllText($ProbeLog, "$locked")
            }
        })
        [void]$form.Controls.Add($button)
    }
    if ($NoActivate) {
        try { [Windows.Forms.Application]::Run($form) }
        finally { $form.Dispose() }
    } else { [void]$form.ShowDialog() }
    return
}

if ($KeyLog) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $form.KeyPreview = $true
    $form.Add_KeyDown({ param($sender, $eventArgs)
        if ($eventArgs.KeyCode -in 'ShiftKey','LShiftKey','RShiftKey') { [IO.File]::AppendAllText($KeyLog, "down $($clock.ElapsedMilliseconds)`n") }
    })
    $form.Add_KeyUp({ param($sender, $eventArgs)
        if ($eventArgs.KeyCode -in 'ShiftKey','LShiftKey','RShiftKey') { [IO.File]::AppendAllText($KeyLog, "up $($clock.ElapsedMilliseconds)`n") }
    })
}

if ($SavePath) {
    $save = New-Object Windows.Forms.Button
    $save.Text = 'Open scratch Save As'
    $save.Location = New-Object Drawing.Point(70, 100)
    $save.Size = New-Object Drawing.Size(200, 45)
    $save.Add_Click({
        $dialog = New-Object Windows.Forms.SaveFileDialog
        $dialog.Title = "$Title Save As"
        $dialog.InitialDirectory = [IO.Path]::GetDirectoryName($SavePath)
        $dialog.Filter = 'Text (*.txt)|*.txt'
        $dialog.RestoreDirectory = $true
        try {
            if ($dialog.ShowDialog($form) -eq [Windows.Forms.DialogResult]::OK -and $dialog.FileName -ieq $SavePath) {
                $stream = [IO.File]::Open($SavePath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
                try {
                    $bytes = [Text.Encoding]::UTF8.GetBytes($SaveContents)
                    $stream.Write($bytes, 0, $bytes.Length)
                } finally { $stream.Dispose() }
            }
        } finally { $dialog.Dispose() }
    })
    [void]$form.Controls.Add($save)
    [void]$form.ShowDialog()
    return
}

$patch = New-Object Windows.Forms.Button
$patch.Text = 'Change patch'
$patch.Location = New-Object Drawing.Point(70, 100)
$patch.Size = New-Object Drawing.Size(110, 45)
$patch.BackColor = [Drawing.Color]::White
$patch.UseVisualStyleBackColor = $false
$patch.Add_Click({ $patch.BackColor = if ($patch.BackColor -eq [Drawing.Color]::White) { [Drawing.Color]::Yellow } else { [Drawing.Color]::White } })
[void]$form.Controls.Add($patch)

$status = New-Object Windows.Forms.Label
$status.Text = 'Untouched'
$status.Location = New-Object Drawing.Point(210, 100)
$status.Size = New-Object Drawing.Size(200, 30)
$status.BackColor = [Drawing.Color]::White
[void]$form.Controls.Add($status)
if ($WatchClicks) {
    $script:clicks = 0
    $status.Text = 'Sibling clicks: 0'
    $patch.Add_Click({ $status.Text = 'Sibling clicks: ' + (++$script:clicks) })
}
$menu = New-Object Windows.Forms.MenuStrip
$file = $menu.Items.Add('Fixture')
$mark = $file.DropDownItems.Add('Mark fixture')
$mark.Add_Click({ $status.Text = 'Menu selected' })
[void]$form.Controls.Add($menu)
$form.MainMenuStrip = $menu

$list = New-Object Windows.Forms.Panel
$list.Location = New-Object Drawing.Point(20, 160)
$list.Size = New-Object Drawing.Size(920, 355)
$list.AutoScroll = $true
for ($i = 0; $i -lt 150; $i++) {
    $item = New-Object Windows.Forms.CheckBox
    $item.Text = "Calibration row $i with a unique detailed label for accessibility frame encoding and readback"
    $item.Location = New-Object Drawing.Point(0, ($i * 20))
    $item.Size = New-Object Drawing.Size(850, 20)
    [void]$list.Controls.Add($item)
}
[void]$form.Controls.Add($list)
[void]$form.ShowDialog()
