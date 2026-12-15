param([string]$Title,[string]$ArmFile,[string]$StateFile)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,Accessibility -TypeDefinition @'
using System;using System.IO;using System.Threading;using System.Windows.Forms;
public class WedgeQuietForm:Form{protected override bool ShowWithoutActivation{get{return true;}}}
public class WedgeButton:Button{
 public static string Arm,State;
 protected override AccessibleObject CreateAccessibilityInstance(){return new BlockingName(this);}
 class BlockingName:Control.ControlAccessibleObject{
  public BlockingName(Button owner):base(owner){}
  public override string Name{get{if(File.Exists(WedgeButton.Arm)){File.Delete(WedgeButton.Arm);File.WriteAllText(WedgeButton.State,"wedged "+DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());Thread.Sleep(15000);File.WriteAllText(WedgeButton.State,"recovered");}return "Provider wedge probe";}set{base.Name=value;}}
 }
}
'@
[WedgeButton]::Arm=$ArmFile;[WedgeButton]::State=$StateFile
$f=[WedgeQuietForm]::new();$f.Text=$Title;$f.ClientSize=[Drawing.Size]::new(420,180)
$b=[WedgeButton]::new();$b.Text='Owned provider probe; never sends messages';$b.SetBounds(10,20,390,40);$f.Controls.Add($b)
[IO.File]::WriteAllText($StateFile,'ready')
try{[Windows.Forms.Application]::Run($f)}finally{$f.Dispose()}
