using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace FarmAccountsLite
{
    internal static class Program
    {
        private const string GeminiModel = "gemini-4-hydrogen";
        private const string GeminiFallbackModel = "gemini-3.1-flash-lite";
        private static readonly string[] GeminiChatModels = new string[] { GeminiModel, GeminiFallbackModel };
        private static readonly object StateLock = new object();
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 67108864 };

        private static HttpListener _listener;
        private static volatile bool _running = true;
        private static string _baseUrl = "";
        private static string _exeDir = "";
        private static string _configDir = "";
        private static string _configFile = "";
        private static string _dbPath = "";
        private static string _customHtmlPath = "";
        private static readonly Stack<byte[]> _htmlRollbackStack = new Stack<byte[]>();

        private static byte[] _embeddedHtml;
        private static byte[] _embeddedIcon;
        private static byte[] _embeddedSqlJs;
        private static byte[] _embeddedSqlWasm;

        private static NotifyIcon _trayIcon;
        private static ApplicationContext _appCtx;

        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                // Enable TLS 1.2 on .NET Framework 4.0+ for Gemini HTTPS API calls
                try
                {
                    ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | SecurityProtocolType.Tls;
                }
                catch { }

                LoadEmbeddedResources();

                if (args != null)
                {
                    for (int i = 0; i < args.Length; i++)
                    {
                        if (string.Equals(args[i], "--health-check", StringComparison.OrdinalIgnoreCase))
                        {
                            if (_embeddedHtml == null || _embeddedHtml.Length < 1000 ||
                                _embeddedSqlJs == null || _embeddedSqlJs.Length < 1000 ||
                                _embeddedSqlWasm == null || _embeddedSqlWasm.Length < 1000)
                            {
                                Console.Error.WriteLine("Embedded resources check failed.");
                                return 1;
                            }
                            Console.WriteLine("FarmAccounts.exe health check OK (HTML=" + _embeddedHtml.Length + " bytes, SQLite WASM=" + _embeddedSqlWasm.Length + " bytes).");
                            return 0;
                        }
                    }
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                InitializePaths();
                int port = FindAvailablePort(18765);
                _baseUrl = "http://127.0.0.1:" + port + "/";

                _listener = new HttpListener();
                _listener.Prefixes.Add(_baseUrl);
                _listener.Start();

                Thread serverThread = new Thread(new ThreadStart(ServerLoop));
                serverThread.IsBackground = true;
                serverThread.Start();

                LaunchAppWindow(_baseUrl);

                _appCtx = new ApplicationContext();
                SetupTrayIcon();
                Application.Run(_appCtx);
                return 0;
            }
            catch (Exception ex)
            {
                try
                {
                    MessageBox.Show(
                        "تعذر تشغيل نظام المبيعات والخزينة:\n" + ex.Message,
                        "FarmAccounts",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
                catch { }
                return 1;
            }
            finally
            {
                ShutdownServer();
            }
        }

        private static void LoadEmbeddedResources()
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            _embeddedHtml = ReadEmbeddedGzip(asm, "app.html.gz");
            _embeddedIcon = ReadEmbeddedRaw(asm, "app_icon.ico");
            _embeddedSqlJs = ReadEmbeddedGzip(asm, "sql-wasm.js.gz");
            _embeddedSqlWasm = ReadEmbeddedGzip(asm, "sql-wasm.wasm.gz");
        }

        private static byte[] ReadEmbeddedRaw(Assembly asm, string name)
        {
            using (Stream s = asm.GetManifestResourceStream(name))
            {
                if (s == null) return new byte[0];
                using (MemoryStream ms = new MemoryStream())
                {
                    s.CopyTo(ms);
                    return ms.ToArray();
                }
            }
        }

        private static byte[] ReadEmbeddedGzip(Assembly asm, string name)
        {
            using (Stream s = asm.GetManifestResourceStream(name))
            {
                if (s == null) return new byte[0];
                using (GZipStream gz = new GZipStream(s, CompressionMode.Decompress))
                using (MemoryStream ms = new MemoryStream())
                {
                    gz.CopyTo(ms);
                    return ms.ToArray();
                }
            }
        }

        private static void InitializePaths()
        {
            _exeDir = AppDomain.CurrentDomain.BaseDirectory;
            _configDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "FarmAccounts");
            if (!Directory.Exists(_configDir)) Directory.CreateDirectory(_configDir);
            _configFile = Path.Combine(_configDir, "config.json");
            _customHtmlPath = Path.Combine(_configDir, "app_custom.html");

            string defaultDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "FarmAccounts");
            if (!Directory.Exists(defaultDir)) Directory.CreateDirectory(defaultDir);
            string defaultDb = Path.Combine(defaultDir, "farm_accounts.db");

            _dbPath = defaultDb;
            try
            {
                if (File.Exists(_configFile))
                {
                    string raw = File.ReadAllText(_configFile, Encoding.UTF8);
                    Dictionary<string, object> cfg = Json.Deserialize<Dictionary<string, object>>(raw);
                    if (cfg != null && cfg.ContainsKey("dbPath"))
                    {
                        string saved = Convert.ToString(cfg["dbPath"] ?? "").Trim();
                        if (!string.IsNullOrEmpty(saved)) _dbPath = saved;
                    }
                }
            }
            catch { }
        }

        private static void SaveConfig()
        {
            try
            {
                Dictionary<string, object> cfg = new Dictionary<string, object>();
                cfg["dbPath"] = _dbPath;
                File.WriteAllText(_configFile, Json.Serialize(cfg), Encoding.UTF8);
            }
            catch { }
        }

        private static int FindAvailablePort(int preferred)
        {
            try
            {
                TcpListener probe = new TcpListener(IPAddress.Loopback, preferred);
                probe.Start();
                probe.Stop();
                return preferred;
            }
            catch
            {
                TcpListener probe = new TcpListener(IPAddress.Loopback, 0);
                probe.Start();
                int port = ((IPEndPoint)probe.LocalEndpoint).Port;
                probe.Stop();
                return port;
            }
        }

        private static void LaunchAppWindow(string url)
        {
            try
            {
                string[] browserCandidates = new string[]
                {
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
                };

                for (int i = 0; i < browserCandidates.Length; i++)
                {
                    if (File.Exists(browserCandidates[i]))
                    {
                        ProcessStartInfo psi = new ProcessStartInfo();
                        psi.FileName = browserCandidates[i];
                        psi.Arguments = "--app=\"" + url + "\" --start-maximized";
                        psi.WindowStyle = ProcessWindowStyle.Maximized;
                        psi.UseShellExecute = false;
                        Process.Start(psi);
                        return;
                    }
                }

                Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
            }
            catch { }
        }

        private static void SetupTrayIcon()
        {
            try
            {
                Icon ico = SystemIcons.Application;
                if (_embeddedIcon != null && _embeddedIcon.Length > 0)
                {
                    using (MemoryStream ms = new MemoryStream(_embeddedIcon))
                    {
                        ico = new Icon(ms);
                    }
                }

                ContextMenuStrip menu = new ContextMenuStrip();
                menu.Items.Add("فتح نظام المبيعات والخزينة", null, delegate { LaunchAppWindow(_baseUrl); });
                menu.Items.Add("فتح مجلد قاعدة البيانات", null, delegate { OpenDbFolder(); });
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("إغلاق البرنامج", null, delegate
                {
                    ShutdownServer();
                    if (_appCtx != null) _appCtx.ExitThread();
                });

                _trayIcon = new NotifyIcon();
                _trayIcon.Icon = ico;
                _trayIcon.Text = "نظام المبيعات والخزينة - FarmAccounts";
                _trayIcon.ContextMenuStrip = menu;
                _trayIcon.Visible = true;
                _trayIcon.DoubleClick += delegate { LaunchAppWindow(_baseUrl); };
            }
            catch { }
        }

        private static void ShutdownServer()
        {
            _running = false;
            try
            {
                if (_listener != null && _listener.IsListening)
                {
                    _listener.Stop();
                    _listener.Close();
                }
            }
            catch { }
            try
            {
                if (_trayIcon != null)
                {
                    _trayIcon.Visible = false;
                    _trayIcon.Dispose();
                    _trayIcon = null;
                }
            }
            catch { }
        }

        private static void ServerLoop()
        {
            while (_running && _listener != null && _listener.IsListening)
            {
                try
                {
                    HttpListenerContext ctx = _listener.GetContext();
                    ThreadPool.QueueUserWorkItem(delegate(object state) { HandleContext(ctx); });
                }
                catch
                {
                    if (!_running) break;
                }
            }
        }

        private static void HandleContext(HttpListenerContext ctx)
        {
            HttpListenerRequest req = ctx.Request;
            HttpListenerResponse res = ctx.Response;
            try
            {
                res.AddHeader("Cache-Control", "no-store");
                string method = (req.HttpMethod ?? "GET").ToUpperInvariant();
                string path = (req.Url != null ? req.Url.AbsolutePath : "/").TrimEnd('/');
                if (string.IsNullOrEmpty(path)) path = "/";

                if (method == "OPTIONS")
                {
                    AddCorsHeaders(res);
                    res.StatusCode = 204;
                    res.Close();
                    return;
                }

                // Static app & assets
                if (method == "GET" && (path == "/" || path == "/index.html"))
                {
                    WriteBytes(res, 200, "text/html; charset=utf-8", GetActiveHtmlBytes());
                    return;
                }
                if (method == "GET" && path == "/api/download-desktop-html")
                {
                    res.AddHeader("Content-Disposition", "attachment; filename=\"FarmAccounts-Desktop.html\"");
                    WriteBytes(res, 200, "text/html; charset=utf-8", GetActiveHtmlBytes());
                    return;
                }
                if (method == "GET" && (path == "/favicon.ico" || path == "/app_icon.ico"))
                {
                    WriteBytes(res, 200, "image/x-icon", _embeddedIcon ?? new byte[0]);
                    return;
                }
                if (method == "GET" && path == "/vendor/sql-wasm.js")
                {
                    WriteBytes(res, 200, "application/javascript; charset=utf-8", _embeddedSqlJs ?? new byte[0]);
                    return;
                }
                if (method == "GET" && path == "/vendor/sql-wasm.wasm")
                {
                    WriteBytes(res, 200, "application/wasm", _embeddedSqlWasm ?? new byte[0]);
                    return;
                }

                // Disk DB Bridge APIs
                if (method == "GET" && path == "/api/disk-db/info")
                {
                    HandleDiskDbInfo(res);
                    return;
                }
                if (method == "GET" && path == "/api/disk-db/load")
                {
                    HandleDiskDbLoad(res);
                    return;
                }
                if (method == "POST" && path == "/api/disk-db/save")
                {
                    HandleDiskDbSave(req, res);
                    return;
                }
                if (method == "POST" && path == "/api/disk-db/backup-now")
                {
                    HandleDiskDbBackupNow(req, res);
                    return;
                }
                if (method == "POST" && path == "/api/disk-db/browse")
                {
                    HandleDiskDbBrowse(res);
                    return;
                }
                if (method == "POST" && path == "/api/disk-db/set-path")
                {
                    HandleDiskDbSetPath(req, res);
                    return;
                }
                if (method == "POST" && path == "/api/disk-db/open-folder")
                {
                    OpenDbFolder();
                    WriteJson(res, 200, new Dictionary<string, object> { { "ok", true } });
                    return;
                }
                if (method == "POST" && path == "/api/disk-db/use-onedrive")
                {
                    HandleUseOneDrive(res);
                    return;
                }
                if (method == "GET" && path == "/api/disk-db/restore-onedrive")
                {
                    HandleRestoreOneDrive(res);
                    return;
                }

                // App source endpoints
                if (method == "GET" && path == "/api/app-source")
                {
                    WriteBytes(res, 200, "text/plain; charset=utf-8", GetActiveHtmlBytes());
                    return;
                }
                if (method == "POST" && path == "/api/app-source/save")
                {
                    byte[] body = ReadAllBytes(req.InputStream);
                    if (body.Length < 10000)
                    {
                        WriteJson(res, 400, new Dictionary<string, object> { { "ok", false }, { "error", "حجم الكود غير صالح." } });
                        return;
                    }
                    lock (StateLock)
                    {
                        _htmlRollbackStack.Push(GetActiveHtmlBytes());
                        File.WriteAllBytes(_customHtmlPath, body);
                    }
                    WriteJson(res, 200, new Dictionary<string, object> { { "ok", true }, { "message", "تم تعديل كود التطبيق وحفظ نسخة أمان سابقة بنجاح!" } });
                    return;
                }
                if (method == "POST" && path == "/api/app-source/rollback")
                {
                    lock (StateLock)
                    {
                        if (_htmlRollbackStack.Count > 0)
                        {
                            File.WriteAllBytes(_customHtmlPath, _htmlRollbackStack.Pop());
                        }
                        else if (File.Exists(_customHtmlPath))
                        {
                            File.Delete(_customHtmlPath);
                        }
                    }
                    WriteJson(res, 200, new Dictionary<string, object> { { "ok", true }, { "message", "تمت استعادة النسخة السابقة بنجاح." } });
                    return;
                }

                // Server-side Gemini AI endpoints
                if (method == "GET" && path == "/api/gemini/status")
                {
                    AddCorsHeaders(res);
                    string apiKey = ResolveGeminiApiKey();
                    WriteJson(res, 200, new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "configured", !string.IsNullOrEmpty(apiKey) },
                        { "model", GeminiModel }
                    });
                    return;
                }
                if (method == "POST" && path == "/api/gemini/verify")
                {
                    AddCorsHeaders(res);
                    HandleGeminiVerify(res);
                    return;
                }
                if (method == "POST" && path == "/api/gemini/chat")
                {
                    AddCorsHeaders(res);
                    HandleGeminiChat(req, res);
                    return;
                }

                if (method == "POST" && path == "/api/shutdown")
                {
                    WriteJson(res, 200, new Dictionary<string, object> { { "ok", true } });
                    ThreadPool.QueueUserWorkItem(delegate(object state)
                    {
                        Thread.Sleep(250);
                        ShutdownServer();
                        try
                        {
                            if (_appCtx != null) _appCtx.ExitThread();
                        }
                        catch { }
                        Environment.Exit(0);
                    });
                    return;
                }

                // Never return HTML 200 for unknown /api/* routes
                WriteJson(res, 404, new Dictionary<string, object> { { "ok", false }, { "error", "Not found" } });
            }
            catch (Exception ex)
            {
                try
                {
                    WriteJson(res, 500, new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } });
                }
                catch { }
            }
        }

        private static void AddCorsHeaders(HttpListenerResponse res)
        {
            res.AddHeader("Access-Control-Allow-Origin", "*");
            res.AddHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
            res.AddHeader("Access-Control-Allow-Headers", "Content-Type, Accept");
        }

        private static byte[] GetActiveHtmlBytes()
        {
            lock (StateLock)
            {
                if (File.Exists(_customHtmlPath))
                {
                    return File.ReadAllBytes(_customHtmlPath);
                }
                return _embeddedHtml ?? new byte[0];
            }
        }

        private static string DetectOneDriveDir()
        {
            string[] envNames = new string[] { "OneDrive", "OneDriveCommercial", "OneDriveConsumer" };
            for (int i = 0; i < envNames.Length; i++)
            {
                string v = Environment.GetEnvironmentVariable(envNames[i]);
                if (!string.IsNullOrEmpty(v) && Directory.Exists(v)) return v;
            }
            string fallback = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "OneDrive");
            return Directory.Exists(fallback) ? fallback : "";
        }

        private static void HandleDiskDbInfo(HttpListenerResponse res)
        {
            string odDir = DetectOneDriveDir();
            string odDbPath = string.IsNullOrEmpty(odDir) ? "" : Path.Combine(Path.Combine(odDir, "FarmAccounts"), "farm_accounts.db");
            bool exists = File.Exists(_dbPath);
            long size = exists ? new FileInfo(_dbPath).Length : 0;
            bool isOd = !string.IsNullOrEmpty(odDir) && _dbPath.StartsWith(odDir, StringComparison.OrdinalIgnoreCase);

            WriteJson(res, 200, new Dictionary<string, object>
            {
                { "ok", true },
                { "engine", "exe-disk-bridge" },
                { "dbPath", _dbPath },
                { "dbFile", Path.GetFileName(_dbPath) },
                { "exists", exists },
                { "size", size },
                { "oneDriveDir", odDir },
                { "oneDriveDbPath", odDbPath },
                { "isOneDrive", isOd }
            });
        }

        private static void HandleDiskDbLoad(HttpListenerResponse res)
        {
            lock (StateLock)
            {
                if (!File.Exists(_dbPath))
                {
                    res.StatusCode = 204;
                    res.Close();
                    return;
                }
                byte[] bytes = File.ReadAllBytes(_dbPath);
                if (bytes.Length <= 16)
                {
                    res.StatusCode = 204;
                    res.Close();
                    return;
                }
                WriteBytes(res, 200, "application/octet-stream", bytes);
            }
        }

        private static void HandleDiskDbSave(HttpListenerRequest req, HttpListenerResponse res)
        {
            byte[] bytes = ReadAllBytes(req.InputStream);
            lock (StateLock)
            {
                string dir = Path.GetDirectoryName(_dbPath);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                File.WriteAllBytes(_dbPath, bytes);
            }
            WriteJson(res, 200, new Dictionary<string, object>
            {
                { "ok", true },
                { "dbPath", _dbPath },
                { "dbFile", Path.GetFileName(_dbPath) },
                { "size", bytes.Length }
            });
        }

        private static void HandleDiskDbBackupNow(HttpListenerRequest req, HttpListenerResponse res)
        {
            byte[] bytes = ReadAllBytes(req.InputStream);
            string backupFile = "";
            string backupPath = "";
            lock (StateLock)
            {
                string dir = Path.GetDirectoryName(_dbPath);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                if (bytes.Length > 16) File.WriteAllBytes(_dbPath, bytes);

                string backupsDir = Path.Combine(dir ?? _configDir, "backups");
                if (!Directory.Exists(backupsDir)) Directory.CreateDirectory(backupsDir);
                string baseName = Path.GetFileNameWithoutExtension(_dbPath);
                backupFile = baseName + "_backup_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + ".db";
                backupPath = Path.Combine(backupsDir, backupFile);
                if (bytes.Length > 16) File.WriteAllBytes(backupPath, bytes);
                else if (File.Exists(_dbPath)) File.Copy(_dbPath, backupPath, true);
            }
            WriteJson(res, 200, new Dictionary<string, object>
            {
                { "ok", true },
                { "dbPath", _dbPath },
                { "dbFile", Path.GetFileName(_dbPath) },
                { "backupPath", backupPath },
                { "backupFile", backupFile },
                { "message", "تم حفظ قاعدة البيانات ونسخة احتياطية مؤرخة (" + backupFile + ") بنجاح." }
            });
        }

        private static void HandleDiskDbBrowse(HttpListenerResponse res)
        {
            string selected = null;
            Thread t = new Thread(new ThreadStart(delegate
            {
                using (SaveFileDialog dlg = new SaveFileDialog())
                {
                    dlg.Title = "تحديد مكان حفظ قاعدة بيانات FarmAccounts";
                    dlg.Filter = "SQLite Database (*.db)|*.db|All Files (*.*)|*.*";
                    dlg.FileName = Path.GetFileName(_dbPath);
                    try
                    {
                        string dir = Path.GetDirectoryName(_dbPath);
                        if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir)) dlg.InitialDirectory = dir;
                    }
                    catch { }
                    if (dlg.ShowDialog() == DialogResult.OK)
                    {
                        selected = dlg.FileName;
                    }
                }
            }));
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join();

            if (string.IsNullOrEmpty(selected))
            {
                WriteJson(res, 200, new Dictionary<string, object> { { "ok", true }, { "cancelled", true } });
                return;
            }
            lock (StateLock)
            {
                _dbPath = selected;
                SaveConfig();
            }
            WriteJson(res, 200, new Dictionary<string, object>
            {
                { "ok", true },
                { "cancelled", false },
                { "dbPath", _dbPath },
                { "dbFile", Path.GetFileName(_dbPath) }
            });
        }

        private static void HandleDiskDbSetPath(HttpListenerRequest req, HttpListenerResponse res)
        {
            string raw = ReadAllText(req.InputStream);
            Dictionary<string, object> body = TryParseDict(raw);
            string desired = body != null && body.ContainsKey("dbPath") ? Convert.ToString(body["dbPath"] ?? "").Trim() : "";
            if (string.IsNullOrEmpty(desired))
            {
                WriteJson(res, 400, new Dictionary<string, object> { { "ok", false }, { "error", "يرجى إدخال مسار صحيح لملف قاعدة البيانات." } });
                return;
            }
            if (!desired.EndsWith(".db", StringComparison.OrdinalIgnoreCase) && !desired.EndsWith(".sqlite", StringComparison.OrdinalIgnoreCase))
            {
                desired += ".db";
            }
            lock (StateLock)
            {
                _dbPath = desired;
                SaveConfig();
            }
            WriteJson(res, 200, new Dictionary<string, object>
            {
                { "ok", true },
                { "dbPath", _dbPath },
                { "dbFile", Path.GetFileName(_dbPath) },
                { "exists", File.Exists(_dbPath) }
            });
        }

        private static void OpenDbFolder()
        {
            try
            {
                string dir = Path.GetDirectoryName(_dbPath);
                if (!string.IsNullOrEmpty(dir))
                {
                    if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                    Process.Start("explorer.exe", "\"" + dir + "\"");
                }
            }
            catch { }
        }

        private static void HandleUseOneDrive(HttpListenerResponse res)
        {
            string odDir = DetectOneDriveDir();
            if (string.IsNullOrEmpty(odDir))
            {
                WriteJson(res, 404, new Dictionary<string, object> { { "ok", false }, { "error", "لم يتم العثور على مجلد OneDrive على هذا الجهاز." } });
                return;
            }
            string targetDir = Path.Combine(odDir, "FarmAccounts");
            if (!Directory.Exists(targetDir)) Directory.CreateDirectory(targetDir);
            string targetDb = Path.Combine(targetDir, "farm_accounts.db");
            lock (StateLock)
            {
                _dbPath = targetDb;
                SaveConfig();
            }
            WriteJson(res, 200, new Dictionary<string, object>
            {
                { "ok", true },
                { "dbPath", _dbPath },
                { "dbFile", Path.GetFileName(_dbPath) },
                { "isOneDrive", true }
            });
        }

        private static void HandleRestoreOneDrive(HttpListenerResponse res)
        {
            string odDir = DetectOneDriveDir();
            if (string.IsNullOrEmpty(odDir))
            {
                WriteJson(res, 404, new Dictionary<string, object> { { "ok", false }, { "error", "لم يتم العثور على مجلد OneDrive على هذا الجهاز." } });
                return;
            }
            string targetDb = Path.Combine(Path.Combine(odDir, "FarmAccounts"), "farm_accounts.db");
            if (!File.Exists(targetDb))
            {
                WriteJson(res, 404, new Dictionary<string, object> { { "ok", false }, { "error", "لم يتم العثور على ملف قاعدة بيانات محفوظ على OneDrive." } });
                return;
            }
            byte[] bytes = File.ReadAllBytes(targetDb);
            WriteBytes(res, 200, "application/octet-stream", bytes);
        }

        private static string ResolveGeminiApiKey()
        {
            string[] varNames = new string[] { "GEMINI_API_KEY", "GOOGLE_API_KEY" };
            EnvironmentVariableTarget[] targets = new EnvironmentVariableTarget[]
            {
                EnvironmentVariableTarget.Process,
                EnvironmentVariableTarget.User,
                EnvironmentVariableTarget.Machine
            };
            for (int v = 0; v < varNames.Length; v++)
            {
                for (int t = 0; t < targets.Length; t++)
                {
                    try
                    {
                        string val = Environment.GetEnvironmentVariable(varNames[v], targets[t]);
                        if (!string.IsNullOrEmpty(val) && val.Trim().Length > 0) return val.Trim();
                    }
                    catch { }
                }
            }

            List<string> dirs = new List<string>();
            if (!string.IsNullOrEmpty(_exeDir)) dirs.Add(_exeDir);
            try { dirs.Add(Directory.GetCurrentDirectory()); } catch { }
            try
            {
                string dbDir = Path.GetDirectoryName(_dbPath);
                if (!string.IsNullOrEmpty(dbDir)) dirs.Add(dbDir);
            }
            catch { }
            if (!string.IsNullOrEmpty(_configDir)) dirs.Add(_configDir);

            string[] fileNames = new string[] { ".env", ".env.txt", "env.txt", "gemini.env", "gemini.env.txt" };
            for (int d = 0; d < dirs.Count; d++)
            {
                for (int f = 0; f < fileNames.Length; f++)
                {
                    string envPath = Path.Combine(dirs[d], fileNames[f]);
                    try
                    {
                        if (!File.Exists(envPath)) continue;
                        string[] lines = File.ReadAllLines(envPath, Encoding.UTF8);
                        for (int j = 0; j < lines.Length; j++)
                        {
                            string line = (lines[j] ?? "").Trim().TrimStart('\uFEFF');
                            if (line.Length == 0 || line.StartsWith("#")) continue;
                            if (line.StartsWith("export ", StringComparison.OrdinalIgnoreCase)) line = line.Substring(7).Trim();
                            int eq = line.IndexOf('=');
                            if (eq > 0)
                            {
                                string k = line.Substring(0, eq).Trim().TrimStart('\uFEFF');
                                if (string.Equals(k, "GEMINI_API_KEY", StringComparison.OrdinalIgnoreCase) ||
                                    string.Equals(k, "GOOGLE_API_KEY", StringComparison.OrdinalIgnoreCase) ||
                                    string.Equals(k, "API_KEY", StringComparison.OrdinalIgnoreCase))
                                {
                                    string val = line.Substring(eq + 1).Trim().Trim('"', '\'');
                                    if (!string.IsNullOrEmpty(val)) return val;
                                }
                            }
                            else if (line.Length >= 20 && (line.StartsWith("AIza") || line.StartsWith("AQ.")))
                            {
                                return line.Trim('"', '\'');
                            }
                        }
                    }
                    catch { }
                }
            }
            return "";
        }

        private static string BuildSystemInstruction(object contextObj)
        {
            string snapshot = "{}";
            try
            {
                if (contextObj != null) snapshot = Json.Serialize(contextObj);
                if (snapshot.Length > 6000) snapshot = snapshot.Substring(0, 6000);
            }
            catch { }

            StringBuilder sb = new StringBuilder();
            sb.AppendLine("You are the intelligent Arabic Accounting & Operations Assistant inside \"نظام المبيعات والخزينة\" (FarmAccounts).");
            sb.AppendLine("Always respond in clear, concise, professional Arabic aligned with the app identity.");
            sb.AppendLine("Return ONLY a single valid JSON object (no markdown fences, no extra prose outside JSON).");
            sb.AppendLine("Supported JSON actions:");
            sb.AppendLine("1) {\"action\":\"reply_text\",\"text\":\"...\"}");
            sb.AppendLine("2) {\"action\":\"log_transaction\",\"transactionType\":\"sale|sale_payment|purchase|purchase_payment|treasury_in|treasury_out\",\"moduleKey\":\"sales|purchases|treasury_general|treasury_bank|treasury_d360\",\"date\":\"YYYY-MM-DD\",\"customer\":\"...\",\"amount\":1000,\"description\":\"...\",\"summary\":\"...\"}");
            sb.AppendLine("3) {\"action\":\"switch_module\",\"target\":\"sales|purchases|treasury_general|treasury_bank|treasury_d360\",\"summary\":\"...\"}");
            sb.AppendLine("4) {\"action\":\"filter_customer\",\"customer\":\"...\",\"moduleKey\":\"sales|purchases|\",\"summary\":\"...\"}");
            sb.AppendLine("5) {\"action\":\"open_summary\",\"summaryType\":\"customers|suppliers|expenses|birds\",\"summary\":\"...\"}");
            sb.AppendLine("6) {\"action\":\"show_balances\"}");
            sb.AppendLine("7) {\"action\":\"update_theme\",\"appTitle\":\"\",\"palette\":\"default|royal_blue|farm_green|purple_gold|teal_modern|crimson_dark|dark_navy|dark_emerald|dark_gemini|slate_pro\",\"fontScale\":\"1\"}");
            sb.AppendLine("8) {\"action\":\"create_tab\",\"name\":\"...\",\"parentName\":\"\",\"type\":\"group|sales|purchases|expenses|treasury|ai_summary|custom_form\",\"includeKeywords\":[],\"excludeKeywords\":[],\"flowType\":\"all|in|out\",\"formFields\":[]}");
            sb.AppendLine("9) {\"action\":\"add_transfer_button\",\"label\":\"...\",\"targetKey\":\"treasury_general|treasury_bank|treasury_d360|sales|purchases\"}");
            sb.AppendLine("10) {\"action\":\"add_ai_rule\",\"keyword\":\"...\",\"category\":\"...\",\"summary\":\"...\"}");
            sb.AppendLine("11) {\"action\":\"delete_feature\",\"name\":\"...\"}");
            sb.AppendLine("12) {\"action\":\"multi\",\"summary\":\"...\",\"actions\":[]}");
            sb.AppendLine("LIVE APP DATA:");
            sb.AppendLine(snapshot);
            return sb.ToString();
        }

        private static Dictionary<string, object> SafeParseActionObject(string rawText)
        {
            string s = (rawText ?? "").Trim();
            if (s.StartsWith("```json", StringComparison.OrdinalIgnoreCase)) s = s.Substring(7).Trim();
            else if (s.StartsWith("```")) s = s.Substring(3).Trim();
            if (s.EndsWith("```")) s = s.Substring(0, s.Length - 3).Trim();

            Dictionary<string, object> parsed = TryParseDict(s);
            if (parsed != null) return parsed;

            int first = s.IndexOf('{');
            int last = s.LastIndexOf('}');
            if (first >= 0 && last > first)
            {
                parsed = TryParseDict(s.Substring(first, last - first + 1));
                if (parsed != null) return parsed;
            }
            return new Dictionary<string, object>
            {
                { "action", "reply_text" },
                { "text", string.IsNullOrEmpty(s) ? "تم استلام رد فارغ من Gemini." : s }
            };
        }

        private static bool IsDailyQuotaError(string errBody)
        {
            if (string.IsNullOrEmpty(errBody)) return false;
            string lower = errBody.ToLowerInvariant();
            return lower.IndexOf("perday") >= 0 || lower.IndexOf("requests per day") >= 0 || lower.IndexOf("limit: 0") >= 0;
        }

        private static void HandleGeminiChat(HttpListenerRequest req, HttpListenerResponse res)
        {
            string raw = ReadAllText(req.InputStream);
            Dictionary<string, object> body = TryParseDict(raw);
            string prompt = (body != null && body.ContainsKey("prompt")) ? Convert.ToString(body["prompt"] ?? "").Trim() : "";
            if (string.IsNullOrEmpty(prompt))
            {
                WriteJson(res, 400, new Dictionary<string, object> { { "ok", false }, { "error", "يرجى كتابة سؤالك أو طلبك أولاً." } });
                return;
            }

            string apiKey = ResolveGeminiApiKey();
            if (string.IsNullOrEmpty(apiKey))
            {
                WriteJson(res, 503, new Dictionary<string, object>
                {
                    { "ok", false },
                    { "code", "API_KEY_MISSING" },
                    { "error", "مفتاح GEMINI_API_KEY غير مضبوط في بيئة التشغيل. أضف GEMINI_API_KEY في متغيرات البيئة أو ملف env.txt بجانب البرنامج." }
                });
                return;
            }

            List<object> contents = new List<object>();
            if (body != null && body.ContainsKey("history"))
            {
                IEnumerable hist = body["history"] as IEnumerable;
                if (hist != null)
                {
                    foreach (object item in hist)
                    {
                        Dictionary<string, object> turn = item as Dictionary<string, object>;
                        if (turn == null) continue;
                        string role = turn.ContainsKey("role") && Convert.ToString(turn["role"]) == "model" ? "model" : "user";
                        string text = turn.ContainsKey("text") ? Convert.ToString(turn["text"] ?? "").Trim() : "";
                        if (!string.IsNullOrEmpty(text))
                        {
                            if (text.Length > 1500) text = text.Substring(0, 1500);
                            contents.Add(new Dictionary<string, object>
                            {
                                { "role", role },
                                { "parts", new object[] { new Dictionary<string, object> { { "text", text } } } }
                            });
                        }
                    }
                }
            }
            contents.Add(new Dictionary<string, object>
            {
                { "role", "user" },
                { "parts", new object[] { new Dictionary<string, object> { { "text", prompt } } } }
            });

            object contextObj = (body != null && body.ContainsKey("context")) ? body["context"] : null;
            string systemInstructionText = BuildSystemInstruction(contextObj);

            int lastStatus = 502;
            string lastErrBody = "";
            string lastTriedModel = GeminiModel;

            for (int mIdx = 0; mIdx < GeminiChatModels.Length; mIdx++)
            {
                string currentModel = GeminiChatModels[mIdx];
                lastTriedModel = currentModel;
                string thinkingLevel = string.Equals(currentModel, GeminiFallbackModel, StringComparison.OrdinalIgnoreCase) ? "MINIMAL" : "LOW";

                Dictionary<string, object> reqPayload = new Dictionary<string, object>
                {
                    { "systemInstruction", new Dictionary<string, object> { { "parts", new object[] { new Dictionary<string, object> { { "text", systemInstructionText } } } } } },
                    { "contents", contents },
                    { "generationConfig", new Dictionary<string, object>
                        {
                            { "responseMimeType", "application/json" },
                            { "thinkingConfig", new Dictionary<string, object> { { "thinkingLevel", thinkingLevel } } }
                        }
                    }
                };

                string endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" + currentModel + ":generateContent";
                byte[] payloadBytes = Encoding.UTF8.GetBytes(Json.Serialize(reqPayload));

                for (int attempt = 0; attempt < 2; attempt++)
                {
                    try
                    {
                        HttpWebRequest webReq = (HttpWebRequest)WebRequest.Create(endpoint);
                        webReq.Method = "POST";
                        webReq.ContentType = "application/json; charset=utf-8";
                        webReq.UserAgent = "aistudio-build";
                        webReq.Headers["x-goog-api-key"] = apiKey;
                        webReq.Timeout = 30000;
                        webReq.ReadWriteTimeout = 30000;
                        webReq.ContentLength = payloadBytes.Length;

                        using (Stream reqStream = webReq.GetRequestStream())
                        {
                            reqStream.Write(payloadBytes, 0, payloadBytes.Length);
                        }

                        string respBody = "";
                        using (HttpWebResponse webResp = (HttpWebResponse)webReq.GetResponse())
                        using (StreamReader sr = new StreamReader(webResp.GetResponseStream(), Encoding.UTF8))
                        {
                            respBody = sr.ReadToEnd();
                        }

                        string modelText = ExtractGeminiCandidateText(respBody);
                        if (string.IsNullOrEmpty(modelText))
                        {
                            WriteJson(res, 502, new Dictionary<string, object> { { "ok", false }, { "error", "لم يُرجع Gemini محتوى نصياً؛ يرجى المحاولة مرة أخرى." } });
                            return;
                        }

                        Dictionary<string, object> action = SafeParseActionObject(modelText);
                        WriteJson(res, 200, new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "model", currentModel },
                            { "action", action }
                        });
                        return;
                    }
                    catch (WebException wex)
                    {
                        int status = 502;
                        string errBody = wex.Message;
                        try
                        {
                            HttpWebResponse errResp = wex.Response as HttpWebResponse;
                            if (errResp != null)
                            {
                                status = (int)errResp.StatusCode;
                                using (StreamReader sr = new StreamReader(errResp.GetResponseStream(), Encoding.UTF8))
                                {
                                    errBody = sr.ReadToEnd();
                                }
                            }
                        }
                        catch { }

                        lastStatus = status;
                        lastErrBody = errBody;

                        bool isDaily = IsDailyQuotaError(errBody);
                        bool hasNextModel = (mIdx + 1) < GeminiChatModels.Length;

                        // Daily quota or model-unavailable: immediately fall back to next model
                        if ((status == 429 && isDaily) || status == 404)
                        {
                            if (hasNextModel) break;
                            goto HandleFailure;
                        }

                        // Transient rate limit / server busy: retry once briefly, then fall back to next model
                        if (status == 429 || status == 500 || status == 502 || status == 503 || status == 504)
                        {
                            if (attempt == 0)
                            {
                                Thread.Sleep(1200);
                                continue;
                            }
                            if (hasNextModel) break;
                        }

                        goto HandleFailure;
                    }
                }
            }

        HandleFailure:
            string friendly = "تعذر إتمام طلب Gemini (HTTP " + lastStatus + ").";
            if (lastStatus == 400 || lastStatus == 401 || lastStatus == 403)
            {
                friendly = "تعذر التحقق من مفتاح Gemini API. يرجى التحقق من المفتاح.";
            }
            else if (lastStatus == 429)
            {
                if (IsDailyQuotaError(lastErrBody))
                {
                    friendly = "تم استنفاد الحصة اليومية للخطة المجانية في Gemini API لجميع النماذج المتاحة. يمكنك تفعيل الفوترة لحسابك في Google AI Studio لرفع الحصة أو الانتظار حتى تجدد الحصة اليومية.";
                }
                else
                {
                    friendly = "تم تجاوز حد الطلبات المؤقت في الدقيقة لخدمة Gemini API. انتظر دقيقة ثم حاول مجدداً.";
                }
            }
            else if (lastStatus == 404)
            {
                friendly = "النموذج المطلوب (" + lastTriedModel + ") غير متاح حالياً.";
            }

            WriteJson(res, lastStatus >= 400 && lastStatus < 600 ? lastStatus : 502, new Dictionary<string, object>
            {
                { "ok", false },
                { "error", friendly },
                { "details", lastErrBody }
            });
        }

        private static void HandleGeminiVerify(HttpListenerResponse res)
        {
            string apiKey = ResolveGeminiApiKey();
            if (string.IsNullOrEmpty(apiKey))
            {
                WriteJson(res, 200, new Dictionary<string, object>
                {
                    { "ok", false },
                    { "configured", false },
                    { "valid", false },
                    { "model", GeminiModel },
                    { "code", "API_KEY_MISSING" },
                    { "message", "مفتاح GEMINI_API_KEY غير مضبوط حالياً. أنشئ ملفاً باسم env.txt أو .env داخل مجلد البرنامج (" + _exeDir + ") واكتب بداخله: GEMINI_API_KEY=مفتاحك ثم اضغط فحص الاتصال الآن." }
                });
                return;
            }

            DateTime startedAt = DateTime.UtcNow;
            // Lightweight GET models metadata check validates the API key without consuming daily generateContent quota
            string endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" + GeminiModel;

            try
            {
                HttpWebRequest webReq = (HttpWebRequest)WebRequest.Create(endpoint);
                webReq.Method = "GET";
                webReq.UserAgent = "aistudio-build";
                webReq.Headers["x-goog-api-key"] = apiKey;
                webReq.Timeout = 12000;
                webReq.ReadWriteTimeout = 12000;

                string respBody = "";
                using (HttpWebResponse webResp = (HttpWebResponse)webReq.GetResponse())
                using (StreamReader sr = new StreamReader(webResp.GetResponseStream(), Encoding.UTF8))
                {
                    respBody = sr.ReadToEnd();
                }

                int latencyMs = Math.Max(1, (int)(DateTime.UtcNow - startedAt).TotalMilliseconds);
                Dictionary<string, object> meta = TryParseDict(respBody);
                if (meta == null || !meta.ContainsKey("name"))
                {
                    WriteJson(res, 200, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "configured", true },
                        { "valid", false },
                        { "model", GeminiModel },
                        { "latencyMs", latencyMs },
                        { "message", "استجاب الخادم ببيانات غير متوقعة من Gemini؛ يرجى المحاولة مجدداً." }
                    });
                    return;
                }

                WriteJson(res, 200, new Dictionary<string, object>
                {
                    { "ok", true },
                    { "configured", true },
                    { "valid", true },
                    { "model", GeminiModel },
                    { "latencyMs", latencyMs },
                    { "message", "الاتصال نشط ومفتاح Gemini API صالح وجاهز للعمل (مع نموذج احتياطي " + GeminiFallbackModel + ")." }
                });
            }
            catch (WebException wex)
            {
                int latencyMs = Math.Max(1, (int)(DateTime.UtcNow - startedAt).TotalMilliseconds);
                int status = 0;
                try
                {
                    HttpWebResponse errResp = wex.Response as HttpWebResponse;
                    if (errResp != null) status = (int)errResp.StatusCode;
                }
                catch { }

                string friendly = "تعذر التحقق من اتصال Gemini API حالياً. تأكد من اتصال الإنترنت ثم أعد المحاولة.";
                if (status == 400 || status == 401 || status == 403)
                {
                    friendly = "مفتاح GEMINI_API_KEY المضبوط غير صالح أو مرفوض من الخدمة. يرجى تحديثه ثم إعادة الفحص.";
                }
                else if (status == 429)
                {
                    friendly = "المفتاح صالح لكن تم تجاوز حصة الاستخدام المؤقتة في Gemini API؛ حاول مجدداً بعد قليل.";
                }
                else if (status == 404)
                {
                    friendly = "النموذج (" + GeminiModel + ") غير متاح حالياً لهذا المفتاح.";
                }

                WriteJson(res, 200, new Dictionary<string, object>
                {
                    { "ok", false },
                    { "configured", true },
                    { "valid", false },
                    { "model", GeminiModel },
                    { "latencyMs", latencyMs },
                    { "upstreamStatus", status },
                    { "message", friendly }
                });
            }
            catch (Exception)
            {
                WriteJson(res, 200, new Dictionary<string, object>
                {
                    { "ok", false },
                    { "configured", true },
                    { "valid", false },
                    { "model", GeminiModel },
                    { "message", "تعذر إتمام فحص الاتصال حالياً؛ يرجى إعادة المحاولة." }
                });
            }
        }

        private static string ExtractGeminiCandidateText(string respBody)
        {
            Dictionary<string, object> root = TryParseDict(respBody);
            if (root == null || !root.ContainsKey("candidates")) return "";
            ArrayList candidates = root["candidates"] as ArrayList;
            if (candidates == null || candidates.Count == 0) return "";
            Dictionary<string, object> first = candidates[0] as Dictionary<string, object>;
            if (first == null || !first.ContainsKey("content")) return "";
            Dictionary<string, object> content = first["content"] as Dictionary<string, object>;
            if (content == null || !content.ContainsKey("parts")) return "";
            ArrayList parts = content["parts"] as ArrayList;
            if (parts == null) return "";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < parts.Count; i++)
            {
                Dictionary<string, object> part = parts[i] as Dictionary<string, object>;
                if (part != null && part.ContainsKey("text"))
                {
                    sb.Append(Convert.ToString(part["text"] ?? ""));
                }
            }
            return sb.ToString().Trim();
        }

        private static Dictionary<string, object> TryParseDict(string text)
        {
            if (string.IsNullOrEmpty(text)) return null;
            try
            {
                return Json.Deserialize<Dictionary<string, object>>(text);
            }
            catch
            {
                return null;
            }
        }

        private static byte[] ReadAllBytes(Stream stream)
        {
            if (stream == null) return new byte[0];
            using (MemoryStream ms = new MemoryStream())
            {
                stream.CopyTo(ms);
                return ms.ToArray();
            }
        }

        private static string ReadAllText(Stream stream)
        {
            byte[] bytes = ReadAllBytes(stream);
            return Encoding.UTF8.GetString(bytes);
        }

        private static void WriteJson(HttpListenerResponse res, int statusCode, object obj)
        {
            string jsonText = Json.Serialize(obj);
            WriteBytes(res, statusCode, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(jsonText));
        }

        private static void WriteBytes(HttpListenerResponse res, int statusCode, string contentType, byte[] data)
        {
            byte[] buf = data ?? new byte[0];
            res.StatusCode = statusCode;
            res.ContentType = contentType;
            res.ContentLength64 = buf.Length;
            using (Stream output = res.OutputStream)
            {
                output.Write(buf, 0, buf.Length);
            }
        }
    }
}
