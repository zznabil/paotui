param([string]$Title,[string]$Control,[string]$State,[int]$Rows=200)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'public class BulkQuietForm : System.Windows.Forms.Form { protected override bool ShowWithoutActivation { get {return true;} } protected override System.Windows.Forms.CreateParams CreateParams {get {var p=base.CreateParams;p.ExStyle|=0x08000000;return p;}} }'
$form=[BulkQuietForm]::new();$form.Text=$Title;$form.ClientSize=[Drawing.Size]::new(620,360)
$first=[Windows.Forms.Button]::new();$first.Text='Stable pixels one';$first.AccessibleName='Needle';$first.SetBounds(5,5,180,30);$form.Controls.Add($first)
$second=[Windows.Forms.Button]::new();$second.Text='Stable pixels two';$second.AccessibleName='Other';$second.SetBounds(190,5,180,30);$form.Controls.Add($second)
$panel=[Windows.Forms.Panel]::new();$panel.SetBounds(5,45,600,300);$panel.AutoScroll=$true;$form.Controls.Add($panel)
for($i=0;$i -lt $Rows;$i++){
 $c=[Windows.Forms.CheckBox]::new();$c.Text="Row $i";$c.Checked=($i%3 -eq 0);$c.SetBounds(0,22*$i,450,22);$panel.Controls.Add($c)
}
$timer=[Windows.Forms.Timer]::new();$timer.Interval=20
$timer.Add_Tick({
 if([IO.File]::Exists($Control)){
  $cmd=[IO.File]::ReadAllText($Control)
  if($cmd -eq 'duplicate'){$second.AccessibleName='Needle';[IO.File]::WriteAllText($State,'duplicate')}
  if($cmd -eq 'reset'){$second.AccessibleName='Other';[IO.File]::WriteAllText($State,'reset')}
 }
})
[IO.File]::WriteAllText($State,'ready');$timer.Start()
try{[Windows.Forms.Application]::Run($form)}finally{$timer.Dispose();$form.Dispose()}
