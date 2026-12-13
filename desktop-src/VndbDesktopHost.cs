using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Forms = System.Windows.Forms;

namespace VndbStudio
{
    internal static class NativeWin32
    {
        public const int DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 = 19;
        public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;

        [DllImport("dwmapi.dll", PreserveSig = true)]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        public static void ApplyTitleBarTheme(Window window, bool dark)
        {
            try
            {
                var hwnd = new WindowInteropHelper(window).Handle;
                if (hwnd == IntPtr.Zero) return;
                int val = dark ? 1 : 0;
                if (DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref val, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, ref val, sizeof(int));
                }
            }
            catch { }
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern uint RegisterWindowMessage(string lpString);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        public static IntPtr CreateKillOnCloseJob()
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return IntPtr.Zero;

            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)length))
                {
                    CloseHandle(job);
                    return IntPtr.Zero;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
            return job;
        }
    }

    internal sealed class DesktopBackend : IDisposable
    {
        private readonly string _appDir;
        private readonly string _dataDir;
        private readonly string _mediaCacheDir;
        private readonly string _password;
        private IntPtr _jobHandle = IntPtr.Zero;
        private Process _bridge;
        private int _port;
        private string _sessionCookieValue;

        public int Port { get { return _port; } }
        public string BaseUrl { get { return "http://127.0.0.1:" + _port; } }
        public string SessionCookieValue { get { return _sessionCookieValue; } }

        public DesktopBackend(string appDir, string dataDir, string mediaCacheDir)
        {
            _appDir = appDir;
            _dataDir = dataDir;
            _mediaCacheDir = mediaCacheDir;
            _password = GenerateHex(32);
        }

        private static string GenerateHex(int byteLen)
        {
            var buf = new byte[byteLen];
            using (var rng = new RNGCryptoServiceProvider()) rng.GetBytes(buf);
            var sb = new StringBuilder(byteLen * 2);
            for (int i = 0; i < buf.Length; i++) sb.Append(buf[i].ToString("x2"));
            return sb.ToString();
        }

        public async Task StartAsync()
        {
            Directory.CreateDirectory(_dataDir);
            Directory.CreateDirectory(_mediaCacheDir);
            string playedPath = Path.Combine(_dataDir, "played.json");
            if (!File.Exists(playedPath))
            {
                File.WriteAllText(playedPath, "{\"records\":[],\"unresolved\":[]}\n", new UTF8Encoding(false));
            }

            string serviceDir = Path.Combine(_appDir, "service-v5");
            string nodeExe = Path.Combine(serviceDir, "node.exe");
            string bridgeJs = Path.Combine(serviceDir, "bridge.cjs");
            if (!File.Exists(nodeExe) || !File.Exists(bridgeJs))
            {
                throw new FileNotFoundException("找不到随包服务文件（service-v5\\node.exe 或 bridge.cjs）。请保持整个程序目录完整。");
            }

            _jobHandle = NativeWin32.CreateKillOnCloseJob();

            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + bridgeJs + "\"",
                WorkingDirectory = serviceDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            psi.EnvironmentVariables["VNDB_DATA_DIR"] = _dataDir;
            psi.EnvironmentVariables["VNDB_MEDIA_CACHE_DIR"] = _mediaCacheDir;
            psi.EnvironmentVariables["SITE_PASSWORD"] = _password;
            psi.EnvironmentVariables["VNDB_WPF_OWNED_BRIDGE"] = "1";

            _bridge = new Process { StartInfo = psi, EnableRaisingEvents = true };
            _bridge.Start();
            if (_jobHandle != IntPtr.Zero)
            {
                NativeWin32.AssignProcessToJobObject(_jobHandle, _bridge.Handle);
            }

            await _bridge.StandardInput.WriteLineAsync("start");
            await _bridge.StandardInput.FlushAsync();

            var serializer = new JavaScriptSerializer();
            using (var cts = new CancellationTokenSource(16000))
            {
                while (!cts.IsCancellationRequested)
                {
                    var lineTask = _bridge.StandardOutput.ReadLineAsync();
                    var done = await Task.WhenAny(lineTask, Task.Delay(16000, cts.Token));
                    if (done != lineTask) throw new TimeoutException("本机服务启动超时，请重试。");
                    string line = await lineTask;
                    if (line == null) throw new InvalidOperationException("本机服务提前退出。");
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    Dictionary<string, object> msg = null;
                    try { msg = serializer.Deserialize<Dictionary<string, object>>(line); } catch { continue; }
                    if (msg == null || !msg.ContainsKey("type")) continue;
                    string type = Convert.ToString(msg["type"]);
                    if (type == "ready" && msg.ContainsKey("port"))
                    {
                        _port = Convert.ToInt32(msg["port"]);
                        break;
                    }
                    if (type == "error")
                    {
                        throw new InvalidOperationException(msg.ContainsKey("message") ? Convert.ToString(msg["message"]) : "本机服务启动失败。");
                    }
                }
            }

            if (_port <= 0) throw new InvalidOperationException("未能获取本机服务端口。");

            // 登录一次拿到 HttpOnly 会话 Cookie，后续注入到共享 WebView2 环境
            await AuthenticateSessionAsync();
        }

        private async Task AuthenticateSessionAsync()
        {
            var cookies = new CookieContainer();
            using (var handler = new HttpClientHandler { CookieContainer = cookies, UseProxy = false })
            using (var client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(10) })
            {
                var serializer = new JavaScriptSerializer();
                string payload = serializer.Serialize(new Dictionary<string, string> { { "password", _password } });
                using (var content = new StringContent(payload, Encoding.UTF8, "application/json"))
                {
                    var resp = await client.PostAsync(BaseUrl + "/api/session/login", content);
                    if (!resp.IsSuccessStatusCode)
                    {
                        throw new InvalidOperationException("本地桌面会话鉴权失败 (" + (int)resp.StatusCode + ")。");
                    }
                }
            }
            var uri = new Uri(BaseUrl + "/");
            foreach (Cookie c in cookies.GetCookies(uri))
            {
                if (c.Name == "vndb_session" && !string.IsNullOrEmpty(c.Value))
                {
                    _sessionCookieValue = c.Value;
                    break;
                }
            }
            if (string.IsNullOrEmpty(_sessionCookieValue))
            {
                throw new InvalidOperationException("未收到桌面会话令牌。");
            }
        }

        public void Stop()
        {
            try
            {
                if (_bridge != null && !_bridge.HasExited)
                {
                    try
                    {
                        _bridge.StandardInput.WriteLine("stop");
                        _bridge.StandardInput.Flush();
                    }
                    catch { }
                    if (!_bridge.WaitForExit(3500))
                    {
                        try { _bridge.Kill(); } catch { }
                    }
                }
            }
            catch { }
        }

        public void Dispose()
        {
            Stop();
            if (_bridge != null) { try { _bridge.Dispose(); } catch { } _bridge = null; }
            if (_jobHandle != IntPtr.Zero) { NativeWin32.CloseHandle(_jobHandle); _jobHandle = IntPtr.Zero; }
        }
    }

    internal sealed class VndbWindow : Window
    {
        private readonly WebView2 _webView;
        private readonly DesktopHostApp _host;
        private readonly string _initialHash;
        public bool IsPrimary { get; private set; }
        private bool _initialized;

        public VndbWindow(DesktopHostApp host, string initialHash, string initialTitle, bool isPrimary, int cascadeIndex)
        {
            _host = host;
            _initialHash = string.IsNullOrWhiteSpace(initialHash) ? "#/" : initialHash;
            IsPrimary = isPrimary;

            Title = string.IsNullOrWhiteSpace(initialTitle) ? "VNDB 中文站 · 视觉小说典藏馆" : (initialTitle + " · VNDB 视觉小说典藏馆");
            Width = isPrimary ? 1380 : 1160;
            Height = isPrimary ? 860 : 780;
            MinWidth = 760;
            MinHeight = 520;
            Background = new SolidColorBrush(host.IsDarkTheme ? System.Windows.Media.Color.FromRgb(11, 14, 20) : System.Windows.Media.Color.FromRgb(243, 246, 251));

            if (isPrimary)
            {
                WindowStartupLocation = WindowStartupLocation.CenterScreen;
            }
            else
            {
                WindowStartupLocation = WindowStartupLocation.Manual;
                double workW = SystemParameters.WorkArea.Width;
                double workH = SystemParameters.WorkArea.Height;
                int offset = (cascadeIndex % 6) * 34;
                Left = Math.Max(20, Math.Min(workW - Width - 20, (workW - Width) / 2 + 56 + offset));
                Top = Math.Max(20, Math.Min(workH - Height - 20, (workH - Height) / 2 + 28 + offset));
            }

            if (host.WindowIcon != null) Icon = host.WindowIcon;

            _webView = new WebView2
            {
                DefaultBackgroundColor = host.IsDarkTheme
                    ? System.Drawing.Color.FromArgb(255, 11, 14, 20)
                    : System.Drawing.Color.FromArgb(255, 243, 246, 251)
            };
            Content = _webView;

            SourceInitialized += (s, e) =>
            {
                NativeWin32.ApplyTitleBarTheme(this, _host.IsDarkTheme);
                if (IsPrimary)
                {
                    var src = HwndSource.FromVisual(this) as HwndSource;
                    if (src != null) src.AddHook(_host.HandleWndProc);
                }
            };
            Loaded += OnLoadedAsync;
            Closing += OnWindowClosing;
            Closed += OnWindowClosed;
        }

        public void HideToTray()
        {
            if (!_host.EnsureTrayIconVisible())
            {
                // 若系统托盘不可用，退回普通最小化到任务栏，绝不让窗口凭空消失
                ShowInTaskbar = true;
                WindowState = WindowState.Minimized;
                return;
            }
            ShowInTaskbar = false;
            Hide();
            _host.NotifyMinimizedToTrayOnce();
        }

        public void MinimizeToTaskbar()
        {
            ShowInTaskbar = true;
            if (!IsVisible) Show();
            WindowState = WindowState.Minimized;
        }

        public void RestoreFromTray()
        {
            ShowInTaskbar = true;
            if (!IsVisible) Show();
            if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
            Activate();
            Topmost = true;
            Topmost = false;
            Focus();
        }

        public void ApplyTheme(bool dark)
        {
            Background = new SolidColorBrush(dark ? System.Windows.Media.Color.FromRgb(11, 14, 20) : System.Windows.Media.Color.FromRgb(243, 246, 251));
            try
            {
                _webView.DefaultBackgroundColor = dark
                    ? System.Drawing.Color.FromArgb(255, 11, 14, 20)
                    : System.Drawing.Color.FromArgb(255, 243, 246, 251);
            }
            catch { }
            NativeWin32.ApplyTitleBarTheme(this, dark);
        }

        public void PostJsonMessage(object obj)
        {
            if (!_initialized || _webView.CoreWebView2 == null) return;
            try
            {
                var serializer = new JavaScriptSerializer();
                _webView.CoreWebView2.PostWebMessageAsJson(serializer.Serialize(obj));
            }
            catch { }
        }

        private async void OnLoadedAsync(object sender, RoutedEventArgs e)
        {
            if (_initialized) return;
            try
            {
                var env = await _host.GetWebViewEnvironmentAsync();
                await _webView.EnsureCoreWebView2Async(env);
                var core = _webView.CoreWebView2;

                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreHostObjectsAllowed = false;
                core.Settings.IsWebMessageEnabled = true;

                // 注入桌面会话 Cookie，免登录直达应用
                var cookie = core.CookieManager.CreateCookie("vndb_session", _host.Backend.SessionCookieValue, "127.0.0.1", "/");
                cookie.IsHttpOnly = true;
                core.CookieManager.AddOrUpdateCookie(cookie);

                core.NewWindowRequested += (s, args) =>
                {
                    args.Handled = true;
                    string target = args.Uri ?? "";
                    if (_host.IsSameOrigin(target))
                    {
                        var uri = new Uri(target);
                        string hash = string.IsNullOrEmpty(uri.Fragment) ? "#/" : uri.Fragment;
                        Dispatcher.BeginInvoke(new Action(() => _host.OpenWindow(hash, "", false)));
                    }
                    else
                    {
                        _host.OpenExternalSafe(target);
                    }
                };

                core.NavigationStarting += (s, args) =>
                {
                    string target = args.Uri ?? "";
                    if (!_host.IsSameOrigin(target) && !target.StartsWith("about:", StringComparison.OrdinalIgnoreCase))
                    {
                        args.Cancel = true;
                        _host.OpenExternalSafe(target);
                    }
                };

                core.WebMessageReceived += (s, args) =>
                {
                    try
                    {
                        var serializer = new JavaScriptSerializer();
                        var msg = serializer.Deserialize<Dictionary<string, object>>(args.WebMessageAsJson);
                        if (msg == null || !msg.ContainsKey("type")) return;
                        _host.HandleWebMessage(this, msg);
                    }
                    catch { }
                };

                _initialized = true;
                string startUrl = _host.Backend.BaseUrl + "/" + (_initialHash.StartsWith("#") ? _initialHash : "#" + _initialHash);
                core.Navigate(startUrl);
            }
            catch (Exception ex)
            {
                MessageBox.Show("无法初始化桌面界面（WebView2）：\n" + ex.Message, "VNDB 中文站", MessageBoxButton.OK, MessageBoxImage.Error);
                if (IsPrimary) _host.ShutdownApplication();
                else Close();
            }
        }

        private void OnWindowClosing(object sender, CancelEventArgs e)
        {
            if (!IsPrimary || _host.IsQuitting) return;

            string action = _host.CloseAction;
            if (action == "ask")
            {
                e.Cancel = true;
                bool remember;
                string picked = CloseChoiceDialog.ShowChoice(this, _host.IsDarkTheme, _host.WindowIcon, out remember);
                if (string.IsNullOrEmpty(picked)) return; // 用户点取消或 ESC，保持窗口打开
                if (remember)
                {
                    _host.SetCloseAction(picked, true);
                }
                ExecuteCloseAction(picked);
                return;
            }

            if (action == "tray")
            {
                e.Cancel = true;
                HideToTray();
            }
            else if (action == "taskbar")
            {
                e.Cancel = true;
                MinimizeToTaskbar();
            }
            // action == "exit" -> 允许正常关闭并退出
        }

        private void ExecuteCloseAction(string action)
        {
            if (action == "tray") HideToTray();
            else if (action == "taskbar") MinimizeToTaskbar();
            else if (action == "exit") _host.ShutdownApplication();
        }

        private void OnWindowClosed(object sender, EventArgs e)
        {
            try { _webView.Dispose(); } catch { }
            _host.OnWindowClosed(this);
        }
    }

    internal static class CloseChoiceDialog
    {
        public static string ShowChoice(Window owner, bool dark, System.Windows.Media.ImageSource icon, out bool remember)
        {
            remember = false;
            string result = null;
            bool rememberChecked = false;

            var bg = dark ? System.Windows.Media.Color.FromRgb(22, 26, 36) : System.Windows.Media.Color.FromRgb(250, 251, 254);
            var fg = dark ? System.Windows.Media.Color.FromRgb(236, 240, 248) : System.Windows.Media.Color.FromRgb(22, 28, 42);
            var muted = dark ? System.Windows.Media.Color.FromRgb(152, 162, 184) : System.Windows.Media.Color.FromRgb(96, 108, 130);
            var cardBg = dark ? System.Windows.Media.Color.FromRgb(32, 38, 52) : System.Windows.Media.Color.FromRgb(238, 242, 249);
            var border = dark ? System.Windows.Media.Color.FromRgb(56, 65, 86) : System.Windows.Media.Color.FromRgb(206, 214, 230);
            var accent = System.Windows.Media.Color.FromRgb(99, 132, 255);
            var danger = System.Windows.Media.Color.FromRgb(239, 83, 108);

            var dlg = new Window
            {
                Title = "关闭 VNDB 视觉小说典藏馆",
                Owner = owner,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
                ResizeMode = ResizeMode.NoResize,
                SizeToContent = SizeToContent.Height,
                Width = 420,
                ShowInTaskbar = false,
                Background = new SolidColorBrush(bg),
                Foreground = new SolidColorBrush(fg),
                FontFamily = new System.Windows.Media.FontFamily("Microsoft YaHei UI, Segoe UI")
            };
            if (icon != null) dlg.Icon = icon;
            dlg.SourceInitialized += (s, e) => NativeWin32.ApplyTitleBarTheme(dlg, dark);

            var root = new System.Windows.Controls.StackPanel { Margin = new Thickness(22, 18, 22, 20) };

            root.Children.Add(new System.Windows.Controls.TextBlock
            {
                Text = "关闭主窗口时希望如何处理？",
                FontSize = 15,
                FontWeight = FontWeights.SemiBold,
                Foreground = new SolidColorBrush(fg),
                Margin = new Thickness(0, 0, 0, 4)
            });
            root.Children.Add(new System.Windows.Controls.TextBlock
            {
                Text = "提示：点击右上角最小化（—）会始终缩小到下方任务栏。",
                FontSize = 12,
                Foreground = new SolidColorBrush(muted),
                Margin = new Thickness(0, 0, 0, 14)
            });

            Func<string, string, System.Windows.Media.Color, System.Windows.Media.Color, Action, System.Windows.Controls.Button> makeBtn =
                (title, desc, fillColor, textColor, onClick) =>
                {
                    var sp = new System.Windows.Controls.StackPanel { HorizontalAlignment = HorizontalAlignment.Left };
                    sp.Children.Add(new System.Windows.Controls.TextBlock
                    {
                        Text = title,
                        FontSize = 13.5,
                        FontWeight = FontWeights.SemiBold,
                        Foreground = new SolidColorBrush(textColor)
                    });
                    sp.Children.Add(new System.Windows.Controls.TextBlock
                    {
                        Text = desc,
                        FontSize = 11.5,
                        Foreground = new SolidColorBrush(textColor),
                        Opacity = 0.82,
                        Margin = new Thickness(0, 2, 0, 0)
                    });
                    var btn = new System.Windows.Controls.Button
                    {
                        Content = sp,
                        HorizontalContentAlignment = HorizontalAlignment.Left,
                        Padding = new Thickness(14, 10, 14, 10),
                        Margin = new Thickness(0, 0, 0, 8),
                        Background = new SolidColorBrush(fillColor),
                        BorderBrush = new SolidColorBrush(border),
                        BorderThickness = new Thickness(1),
                        Cursor = System.Windows.Input.Cursors.Hand
                    };
                    btn.Click += (s, e) => { onClick(); dlg.DialogResult = true; };
                    return btn;
                };

            root.Children.Add(makeBtn(
                "缩小到下方任务栏",
                "窗口最小化并保留在任务栏中，点击任务栏图标即刻恢复",
                accent,
                Colors.White,
                () => { result = "taskbar"; }));

            root.Children.Add(makeBtn(
                "收进右下角系统托盘（后台运行）",
                "隐藏任务栏图标，点击右下角托盘图标恢复或右键退出",
                cardBg,
                fg,
                () => { result = "tray"; }));

            root.Children.Add(makeBtn(
                "完全关闭并退出程序",
                "关闭窗口并彻底停止本地后台服务",
                cardBg,
                danger,
                () => { result = "exit"; }));

            var foot = new System.Windows.Controls.DockPanel { Margin = new Thickness(0, 6, 0, 0) };
            var chk = new System.Windows.Controls.CheckBox
            {
                Content = "记住我的选择，下次不再询问",
                Foreground = new SolidColorBrush(muted),
                VerticalAlignment = VerticalAlignment.Center,
                FontSize = 12
            };
            chk.Checked += (s, e) => { rememberChecked = true; };
            chk.Unchecked += (s, e) => { rememberChecked = false; };

            var cancelBtn = new System.Windows.Controls.Button
            {
                Content = "取消",
                Padding = new Thickness(14, 5, 14, 5),
                Background = new SolidColorBrush(cardBg),
                Foreground = new SolidColorBrush(fg),
                BorderBrush = new SolidColorBrush(border),
                BorderThickness = new Thickness(1),
                IsCancel = true,
                Cursor = System.Windows.Input.Cursors.Hand
            };
            System.Windows.Controls.DockPanel.SetDock(cancelBtn, System.Windows.Controls.Dock.Right);
            foot.Children.Add(cancelBtn);
            foot.Children.Add(chk);
            root.Children.Add(foot);

            dlg.Content = root;
            dlg.ShowDialog();
            remember = rememberChecked;
            return result;
        }
    }

    internal sealed class DesktopHostApp
    {
        private readonly string _appDir;
        private readonly string _userDataDir;
        private readonly string _dataDir;
        private readonly string _settingsFile;
        private readonly List<VndbWindow> _windows = new List<VndbWindow>();
        private readonly object _envLock = new object();
        private Task<CoreWebView2Environment> _envTask;
        private VndbWindow _primaryWindow;
        private Forms.NotifyIcon _trayIcon;
        private Icon _trayIconObj;
        private Forms.ToolStripMenuItem _trayAskItem;
        private Forms.ToolStripMenuItem _trayTaskbarItem;
        private Forms.ToolStripMenuItem _trayTrayItem;
        private Forms.ToolStripMenuItem _trayExitItem;
        private readonly uint _taskbarCreatedMsg = NativeWin32.RegisterWindowMessage("TaskbarCreated");
        private int _cascadeCounter;
        private bool _trayHintShown;

        public DesktopBackend Backend { get; private set; }
        public System.Windows.Media.ImageSource WindowIcon { get; private set; }
        public string CloseAction { get; private set; }
        public bool MinimizeToTray { get { return CloseAction == "tray"; } }
        public bool IsDarkTheme { get; private set; }
        public bool IsQuitting { get; private set; }

        public DesktopHostApp(string appDir)
        {
            _appDir = appDir;
            _userDataDir = Path.Combine(appDir, "user-data");
            _dataDir = Path.Combine(_userDataDir, "data");
            _settingsFile = Path.Combine(_dataDir, "desktop-settings.json");
            CloseAction = "ask";
            IsDarkTheme = true;
            LoadSettingsFromDisk();
            LoadIcon();
        }

        private static string NormalizeCloseAction(string raw)
        {
            if (raw == "tray" || raw == "taskbar" || raw == "exit" || raw == "ask") return raw;
            return "ask";
        }

        private string ResolveIconFilePath()
        {
            string p0 = Path.Combine(_appDir, "vndb-app-icon.ico");
            if (File.Exists(p0)) return p0;
            string p1 = Path.Combine(_appDir, "desktop-src", "vndb-app-icon.ico");
            if (File.Exists(p1)) return p1;
            string p2 = Path.Combine(_appDir, "app.ico");
            if (File.Exists(p2)) return p2;
            return null;
        }

        private void LoadIcon()
        {
            try
            {
                string icoFile = ResolveIconFilePath();
                if (icoFile != null)
                {
                    var decoder = System.Windows.Media.Imaging.BitmapDecoder.Create(
                        new Uri(icoFile, UriKind.Absolute),
                        System.Windows.Media.Imaging.BitmapCreateOptions.PreservePixelFormat,
                        System.Windows.Media.Imaging.BitmapCacheOption.OnLoad);
                    if (decoder.Frames.Count > 0)
                    {
                        WindowIcon = decoder.Frames[0];
                        WindowIcon.Freeze();
                        return;
                    }
                }
                string exePath = Process.GetCurrentProcess().MainModule.FileName;
                using (var ico = System.Drawing.Icon.ExtractAssociatedIcon(exePath))
                {
                    if (ico != null)
                    {
                        WindowIcon = Imaging.CreateBitmapSourceFromHIcon(
                            ico.Handle, Int32Rect.Empty, System.Windows.Media.Imaging.BitmapSizeOptions.FromEmptyOptions());
                        WindowIcon.Freeze();
                    }
                }
            }
            catch { }
        }

        private void LoadSettingsFromDisk()
        {
            try
            {
                if (!File.Exists(_settingsFile)) return;
                var serializer = new JavaScriptSerializer();
                var map = serializer.Deserialize<Dictionary<string, object>>(File.ReadAllText(_settingsFile, Encoding.UTF8));
                if (map == null) return;
                if (map.ContainsKey("closeAction") && map["closeAction"] is string)
                {
                    CloseAction = NormalizeCloseAction((string)map["closeAction"]);
                }
                if (map.ContainsKey("theme") && map["theme"] is string) IsDarkTheme = !string.Equals((string)map["theme"], "light", StringComparison.OrdinalIgnoreCase);
            }
            catch { }
        }

        public void SetCloseAction(string action, bool broadcast)
        {
            CloseAction = NormalizeCloseAction(action);
            SyncTrayMenuChecks();
            SaveCloseActionToDisk();
            if (broadcast)
            {
                Application.Current.Dispatcher.BeginInvoke(new Action(() =>
                {
                    BroadcastMessage(new Dictionary<string, object>
                    {
                        { "type", "settingsUpdated" },
                        { "settings", new Dictionary<string, object> { { "closeAction", CloseAction }, { "minimizeToTray", CloseAction == "tray" } } }
                    });
                }));
            }
        }

        private void SyncTrayMenuChecks()
        {
            if (_trayAskItem != null) _trayAskItem.Checked = CloseAction == "ask";
            if (_trayTaskbarItem != null) _trayTaskbarItem.Checked = CloseAction == "taskbar";
            if (_trayTrayItem != null) _trayTrayItem.Checked = CloseAction == "tray";
            if (_trayExitItem != null) _trayExitItem.Checked = CloseAction == "exit";
        }

        private void SaveCloseActionToDisk()
        {
            try
            {
                Directory.CreateDirectory(_dataDir);
                var serializer = new JavaScriptSerializer();
                Dictionary<string, object> map = null;
                if (File.Exists(_settingsFile))
                {
                    try { map = serializer.Deserialize<Dictionary<string, object>>(File.ReadAllText(_settingsFile, Encoding.UTF8)); } catch { }
                }
                if (map == null) map = new Dictionary<string, object>();
                map["closeAction"] = CloseAction;
                map["minimizeToTray"] = CloseAction == "tray";
                string tmp = _settingsFile + ".host.tmp";
                File.WriteAllText(tmp, serializer.Serialize(map), new UTF8Encoding(false));
                if (File.Exists(_settingsFile)) File.Delete(_settingsFile);
                File.Move(tmp, _settingsFile);
            }
            catch { }
        }

        public bool IsSameOrigin(string url)
        {
            Uri parsed;
            if (!Uri.TryCreate(url, UriKind.Absolute, out parsed)) return false;
            return parsed.Scheme == "http" && parsed.Host == "127.0.0.1" && parsed.Port == Backend.Port;
        }

        public void OpenExternalSafe(string url)
        {
            Uri parsed;
            if (!Uri.TryCreate(url, UriKind.Absolute, out parsed)) return;
            if (parsed.Scheme != "http" && parsed.Scheme != "https") return;
            try { Process.Start(new ProcessStartInfo(parsed.AbsoluteUri) { UseShellExecute = true }); } catch { }
        }

        public Task<CoreWebView2Environment> GetWebViewEnvironmentAsync()
        {
            lock (_envLock)
            {
                if (_envTask == null)
                {
                    string profile = Path.Combine(_userDataDir, "webview2-profile");
                    Directory.CreateDirectory(profile);
                    _envTask = CoreWebView2Environment.CreateAsync(null, profile);
                }
                return _envTask;
            }
        }

        public bool EnsureTrayIconVisible()
        {
            try
            {
                if (_trayIcon == null) SetupTrayIcon();
                if (_trayIcon == null) return false;
                if (!_trayIcon.Visible) _trayIcon.Visible = true;
                return _trayIcon.Visible;
            }
            catch
            {
                return false;
            }
        }

        public IntPtr HandleWndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (_taskbarCreatedMsg != 0 && (uint)msg == _taskbarCreatedMsg && !IsQuitting)
            {
                try
                {
                    if (_trayIcon != null)
                    {
                        _trayIcon.Visible = false;
                        _trayIcon.Visible = true;
                    }
                    else
                    {
                        SetupTrayIcon();
                    }
                }
                catch { }
            }
            return IntPtr.Zero;
        }

        public void SetupTrayIcon()
        {
            if (_trayIcon != null)
            {
                try { _trayIcon.Visible = true; } catch { }
                return;
            }
            Icon trayIco = null;
            try
            {
                string icoFile = ResolveIconFilePath();
                if (icoFile != null)
                {
                    try { trayIco = new Icon(icoFile, new System.Drawing.Size(32, 32)); }
                    catch { trayIco = new Icon(icoFile); }
                }
                if (trayIco == null)
                {
                    string exePath = Process.GetCurrentProcess().MainModule.FileName;
                    trayIco = System.Drawing.Icon.ExtractAssociatedIcon(exePath);
                }
            }
            catch { }
            _trayIconObj = trayIco;

            var menu = new Forms.ContextMenuStrip();

            var showItem = new Forms.ToolStripMenuItem("显示主窗口");
            showItem.Font = new Font(showItem.Font, System.Drawing.FontStyle.Bold);
            showItem.Click += (s, e) => Application.Current.Dispatcher.BeginInvoke(new Action(ShowPrimaryWindow));
            menu.Items.Add(showItem);
            menu.Items.Add(new Forms.ToolStripSeparator());

            var openDiscover = new Forms.ToolStripMenuItem("新开窗口：作品发现");
            openDiscover.Click += (s, e) => Application.Current.Dispatcher.BeginInvoke(new Action(() => OpenWindow("#/vn", "作品发现", false)));
            menu.Items.Add(openDiscover);

            var openPlayed = new Forms.ToolStripMenuItem("新开窗口：游玩档案");
            openPlayed.Click += (s, e) => Application.Current.Dispatcher.BeginInvoke(new Action(() => OpenWindow("#/played", "游玩档案", false)));
            menu.Items.Add(openPlayed);

            var openFav = new Forms.ToolStripMenuItem("新开窗口：我的收藏");
            openFav.Click += (s, e) => Application.Current.Dispatcher.BeginInvoke(new Action(() => OpenWindow("#/favorites", "我的收藏", false)));
            menu.Items.Add(openFav);

            var openReco = new Forms.ToolStripMenuItem("新开窗口：为我推荐");
            openReco.Click += (s, e) => Application.Current.Dispatcher.BeginInvoke(new Action(() => OpenWindow("#/recommend", "为我推荐", false)));
            menu.Items.Add(openReco);

            menu.Items.Add(new Forms.ToolStripSeparator());

            var closeMenu = new Forms.ToolStripMenuItem("点关闭（×）时的行为");
            _trayAskItem = new Forms.ToolStripMenuItem("每次询问（推荐）");
            _trayAskItem.Click += (s, e) => SetCloseAction("ask", true);
            _trayTaskbarItem = new Forms.ToolStripMenuItem("缩小到下方任务栏");
            _trayTaskbarItem.Click += (s, e) => SetCloseAction("taskbar", true);
            _trayTrayItem = new Forms.ToolStripMenuItem("收进后台托盘");
            _trayTrayItem.Click += (s, e) => SetCloseAction("tray", true);
            _trayExitItem = new Forms.ToolStripMenuItem("完全关闭退出");
            _trayExitItem.Click += (s, e) => SetCloseAction("exit", true);
            closeMenu.DropDownItems.Add(_trayAskItem);
            closeMenu.DropDownItems.Add(_trayTaskbarItem);
            closeMenu.DropDownItems.Add(_trayTrayItem);
            closeMenu.DropDownItems.Add(_trayExitItem);
            SyncTrayMenuChecks();
            menu.Items.Add(closeMenu);

            menu.Items.Add(new Forms.ToolStripSeparator());

            var exitItem = new Forms.ToolStripMenuItem("彻底退出 VNDB");
            exitItem.Click += (s, e) => Application.Current.Dispatcher.BeginInvoke(new Action(ShutdownApplication));
            menu.Items.Add(exitItem);

            _trayIcon = new Forms.NotifyIcon
            {
                Icon = trayIco ?? SystemIcons.Application,
                Text = "VNDB 视觉小说典藏馆",
                ContextMenuStrip = menu,
                Visible = true
            };
            _trayIcon.DoubleClick += (s, e) => Application.Current.Dispatcher.BeginInvoke(new Action(ShowPrimaryWindow));
            _trayIcon.MouseClick += (s, e) =>
            {
                if (e.Button == Forms.MouseButtons.Left)
                {
                    Application.Current.Dispatcher.BeginInvoke(new Action(ShowPrimaryWindow));
                }
            };
        }

        public void NotifyMinimizedToTrayOnce()
        {
            if (_trayHintShown || _trayIcon == null) return;
            _trayHintShown = true;
            try
            {
                _trayIcon.ShowBalloonTip(
                    2600,
                    "VNDB 视觉小说典藏馆已在后台运行",
                    "单击或双击右下角托盘图标可随时唤醒；右键菜单支持一键新开档案窗口或彻底退出。",
                    Forms.ToolTipIcon.Info);
            }
            catch { }
        }

        public void ShowPrimaryWindow()
        {
            if (_primaryWindow == null)
            {
                OpenWindow("#/", "", true);
                return;
            }
            _primaryWindow.RestoreFromTray();
        }

        public VndbWindow OpenWindow(string hash, string title, bool isPrimary)
        {
            var win = new VndbWindow(this, hash, title, isPrimary, _cascadeCounter++);
            _windows.Add(win);
            if (isPrimary) _primaryWindow = win;
            win.Show();
            win.Activate();
            return win;
        }

        public void HandleWebMessage(VndbWindow sender, Dictionary<string, object> msg)
        {
            string type = Convert.ToString(msg["type"]);
            if (type == "openWindow")
            {
                string hash = msg.ContainsKey("hash") ? Convert.ToString(msg["hash"]) : "#/";
                string title = msg.ContainsKey("title") ? Convert.ToString(msg["title"]) : "";
                OpenWindow(hash, title, false);
            }
            else if (type == "hideToTray")
            {
                if (_primaryWindow != null) _primaryWindow.HideToTray();
            }
            else if (type == "openExternal")
            {
                if (msg.ContainsKey("url")) OpenExternalSafe(Convert.ToString(msg["url"]));
            }
            else if (type == "setTitle")
            {
                string title = msg.ContainsKey("title") ? Convert.ToString(msg["title"]) : "";
                if (!string.IsNullOrWhiteSpace(title)) sender.Title = title;
            }
            else if (type == "settingsChanged" && msg.ContainsKey("settings"))
            {
                var settings = msg["settings"] as Dictionary<string, object>;
                if (settings != null)
                {
                    if (settings.ContainsKey("closeAction") && settings["closeAction"] is string)
                    {
                        CloseAction = NormalizeCloseAction((string)settings["closeAction"]);
                        SyncTrayMenuChecks();
                    }
                    else if (settings.ContainsKey("minimizeToTray") && settings["minimizeToTray"] is bool)
                    {
                        CloseAction = (bool)settings["minimizeToTray"] ? "tray" : "exit";
                        SyncTrayMenuChecks();
                    }
                    if (settings.ContainsKey("theme") && settings["theme"] is string)
                    {
                        bool dark = !string.Equals((string)settings["theme"], "light", StringComparison.OrdinalIgnoreCase);
                        if (dark != IsDarkTheme)
                        {
                            IsDarkTheme = dark;
                            foreach (var w in _windows.ToArray()) w.ApplyTheme(dark);
                        }
                    }
                }
            }
        }

        private void BroadcastMessage(object obj)
        {
            foreach (var w in _windows.ToArray()) w.PostJsonMessage(obj);
        }

        public void OnWindowClosed(VndbWindow win)
        {
            _windows.Remove(win);
            if (win == _primaryWindow)
            {
                _primaryWindow = null;
                ShutdownApplication();
            }
        }

        public void ShutdownApplication()
        {
            if (IsQuitting) return;
            IsQuitting = true;
            foreach (var w in _windows.ToArray())
            {
                try { w.Close(); } catch { }
            }
            if (_trayIcon != null)
            {
                try { _trayIcon.Visible = false; _trayIcon.Dispose(); } catch { }
                _trayIcon = null;
            }
            if (_trayIconObj != null)
            {
                try { _trayIconObj.Dispose(); } catch { }
                _trayIconObj = null;
            }
            if (Backend != null)
            {
                Backend.Dispose();
                Backend = null;
            }
            if (Application.Current != null)
            {
                Application.Current.Shutdown(0);
            }
        }

        public async Task StartAsync(EventWaitHandle wakeEvent)
        {
            Backend = new DesktopBackend(_appDir, _dataDir, Path.Combine(_userDataDir, "media-cache"));
            await Backend.StartAsync();

            SetupTrayIcon();
            OpenWindow("#/", "", true);

            // 后台监听单实例唤醒事件（当用户在后台托盘模式下再次双击快捷方式时立刻恢复窗口）
            ThreadPool.RegisterWaitForSingleObject(wakeEvent, (state, timedOut) =>
            {
                if (!IsQuitting && Application.Current != null)
                {
                    Application.Current.Dispatcher.BeginInvoke(new Action(ShowPrimaryWindow));
                }
            }, null, -1, false);
        }
    }

    internal static class Program
    {
        private static string HashPath(string path)
        {
            using (var sha = SHA256.Create())
            {
                var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(path.ToLowerInvariant()));
                var sb = new StringBuilder(16);
                for (int i = 0; i < 8; i++) sb.Append(bytes[i].ToString("x2"));
                return sb.ToString();
            }
        }

        [STAThread]
        private static int Main()
        {
            string appDir = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory);
            string id = HashPath(appDir);
            string mutexName = "Local\\VNDB_Studio_Mutex_" + id;
            string wakeName = "Local\\VNDB_Studio_Wake_" + id;

            bool createdNew;
            using (var mutex = new Mutex(true, mutexName, out createdNew))
            using (var wakeEvent = new EventWaitHandle(false, EventResetMode.AutoReset, wakeName))
            {
                if (!createdNew)
                {
                    // 已有实例在运行（可能在托盘后台）：发信号唤醒它并退出自己
                    try { wakeEvent.Set(); } catch { }
                    return 0;
                }

                var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                var host = new DesktopHostApp(appDir);

                app.Startup += async (s, e) =>
                {
                    try
                    {
                        await host.StartAsync(wakeEvent);
                    }
                    catch (Exception ex)
                    {
                        MessageBox.Show("启动 VNDB 视觉小说典藏馆失败：\n" + ex.Message, "VNDB 中文站", MessageBoxButton.OK, MessageBoxImage.Error);
                        host.ShutdownApplication();
                    }
                };
                app.Exit += (s, e) => host.ShutdownApplication();
                return app.Run();
            }
        }
    }
}
