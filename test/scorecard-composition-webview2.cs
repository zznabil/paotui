using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using Microsoft.Web.WebView2.Wpf;
using System.Windows.Threading;
using Forms = System.Windows.Forms;

namespace Scorecard
{
    public static class CompositionHost
    {
        [DllImport("user32.dll")] private static extern IntPtr GetFocus();
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern IntPtr SetFocus(IntPtr hwnd);

        private sealed class DialogOwner : Forms.IWin32Window
        {
            public DialogOwner(Window window) { Handle = new WindowInteropHelper(window).Handle; }
            public IntPtr Handle { get; private set; }
        }

        private sealed class CoverLauncher : IDisposable
        {
            private readonly Window owner;
            private readonly string script, request, ready, probeLog;
            private readonly DispatcherTimer timer;
            private Process cover;

            public CoverLauncher(Window owner, string script, string scratch)
            {
                this.owner = owner;
                this.script = script;
                request = Path.Combine(scratch, "cover-request");
                ready = Path.Combine(scratch, "cover-ready");
                probeLog = Path.Combine(scratch, "foreground-refusal.log");
                timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(100) };
                timer.Tick += Update;
                timer.Start();
            }

            private void Update(object sender, EventArgs args)
            {
                if (!File.Exists(request)) { StopCover(); return; }
                if (cover != null) return;
                var fields = File.ReadAllText(request).TrimEnd().Split(' ');
                int left, top;
                if (fields.Length != 3 || (fields[0] != "ordinary" && fields[0] != "locked") ||
                    !Int32.TryParse(fields[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out left) ||
                    !Int32.TryParse(fields[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out top))
                    throw new InvalidOperationException("Invalid owned cover request");
                var title = owner.Title + "-" + fields[0] + "-cover";
                var shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
                var command = String.Format(CultureInfo.InvariantCulture,
                    "-NoProfile -NonInteractive -STA -File \"{0}\" -Title \"{1}\" -WatchClicks -MarkerColor \"#2C66BD\" -Left {2} -Top {3}",
                    script, title, left, top);
                if (fields[0] == "locked") command += " -LockOnClick -ProbeLog \"" + probeLog + "\"";
                var start = new ProcessStartInfo(shell, command) { UseShellExecute = false };
                var hwnd = new WindowInteropHelper(owner).Handle;
                if (hwnd == IntPtr.Zero || GetForegroundWindow() != hwnd)
                    throw new InvalidOperationException("Exact composition window lost foreground before cover launch");
                // Normal startup inherits eligibility from the foreground process, not the Node runner.
                cover = Process.Start(start);
                File.WriteAllText(ready + ".tmp", String.Format(CultureInfo.InvariantCulture, "{0} {1}",
                    cover.Id, cover.StartTime.ToUniversalTime().Ticks));
                File.Move(ready + ".tmp", ready);
            }

            private void StopCover()
            {
                if (cover == null) return;
                if (!cover.HasExited)
                {
                    cover.Kill();
                    if (!cover.WaitForExit(3000)) throw new TimeoutException("Owned cover did not exit");
                }
                cover.Dispose();
                cover = null;
                File.Delete(ready);
            }

            public void Dispose()
            {
                timer.Stop();
                StopCover();
            }
        }

        private static TextBox Edit(string label)
        {
            var edit = new TextBox { Text = "scratch" };
            AutomationProperties.SetName(edit, label);
            return edit;
        }

        public static void Run(string title, string page, string profile, string coverScript)
        {
            var scratch = Path.GetDirectoryName(profile);
            Action<string> log = entry => File.AppendAllText(Path.Combine(scratch, "app.log"), entry + Environment.NewLine);
            var window = new Window { Title = title, Left = 30, Top = 30, Width = 720, Height = 490 };
            var nativeEdit = Edit("Native edit");
            var openModal = new Button { Content = "Open independent modal" };
            var clear = new Button { Content = "Clear keyboard focus" };
            var controls = new StackPanel();
            controls.Children.Add(nativeEdit);
            controls.Children.Add(openModal);
            controls.Children.Add(clear);
            DockPanel.SetDock(controls, Dock.Top);
            var web = new WebView2CompositionControl {
                CreationProperties = new CoreWebView2CreationProperties {
                    UserDataFolder = profile,
                    AdditionalBrowserArguments = "--force-renderer-accessibility --enable-features=UiaProvider --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-background-networking"
                }
            };
            var root = new DockPanel();
            root.Children.Add(controls);
            root.Children.Add(web);
            window.Content = root;

            clear.Click += delegate {
                Keyboard.ClearFocus();
                SetFocus(IntPtr.Zero);
                log(GetFocus() == IntPtr.Zero ? "no keyboard focus" : "keyboard focus remains");
            };
            openModal.Click += delegate {
                var modal = new Window { Title = title + " Modal", Owner = window, Width = 330, Height = 145,
                    WindowStartupLocation = WindowStartupLocation.CenterOwner };
                var edit = Edit("Modal edit");
                var close = new Button { Content = "Close owned modal" };
                var panel = new StackPanel();
                panel.Children.Add(edit);
                panel.Children.Add(close);
                modal.Content = panel;
                close.Click += delegate { modal.Close(); };
                edit.GotKeyboardFocus += delegate { log("modal keyboard focus"); };
                modal.Loaded += delegate { Keyboard.Focus(edit); };
                modal.ShowDialog();
            };

            var source = new Uri(page);
            int saves = 0;
            window.Loaded += async delegate {
                await web.EnsureCoreWebView2Async();
                web.CoreWebView2.WebMessageReceived += (sender, message) => {
                    if (new Uri(message.Source) != source || message.TryGetWebMessageAsString() != "save") return;
                    // Return from the WebView callback before opening the native picker.
                    window.Dispatcher.BeginInvoke(new Action(() => {
                        int trial = ++saves;
                        string expected = Path.Combine(scratch, "saved-" + trial + ".txt");
                        log("open " + trial);
                        using (var dialog = new Forms.SaveFileDialog {
                            Title = title + " Save As " + trial, InitialDirectory = scratch, RestoreDirectory = true,
                            Filter = "Text (*.txt)|*.txt", AutoUpgradeEnabled = true
                        }) {
                            if (dialog.ShowDialog(new DialogOwner(window)) != Forms.DialogResult.OK) {
                                log("cancel " + trial);
                            } else if (String.Equals(dialog.FileName, expected, StringComparison.OrdinalIgnoreCase)) {
                                using (var file = new FileStream(expected, FileMode.CreateNew, FileAccess.Write)) {
                                    byte[] bytes = System.Text.Encoding.UTF8.GetBytes("Paotui owned WebView2 Save As " + trial + "\n");
                                    file.Write(bytes, 0, bytes.Length);
                                }
                                log("save " + trial);
                            } else {
                                log("unexpected destination " + trial);
                            }
                        }
                    }));
                };
                web.Source = source;
            };
            window.Closed += delegate { web.Dispose(); };
            using (new CoverLauncher(window, coverScript, scratch))
                new Application().Run(window);
        }
    }
}
