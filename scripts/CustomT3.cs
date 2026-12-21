using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Diagnostics;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using System.Windows.Forms;

class CustomT3 {
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int how);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int id);
    [DllImport("user32.dll")] static extern int GetClassName(IntPtr h, System.Text.StringBuilder name, int size);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
    delegate bool Visit(IntPtr h, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);

    static Process Existing(string root) {
        string repo = File.ReadAllText(Path.Combine(root, "source.txt")).Trim();
        using (var query = new System.Management.ManagementObjectSearcher(
            "SELECT ProcessId, ExecutablePath, CommandLine FROM Win32_Process WHERE Name='electron.exe'"))
        using (var rows = query.Get()) {
            foreach (System.Management.ManagementObject row in rows) {
                string exe = row["ExecutablePath"] as string;
                string cmd = row["CommandLine"] as string;
                if (exe == null || cmd == null || cmd.Contains("--type=") ||
                    !cmd.Replace('\\','/').Contains("dist-electron/main.cjs")) continue;
                if (!exe.StartsWith(Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(root)), "runtimes") + "\\", StringComparison.OrdinalIgnoreCase) &&
                    !exe.StartsWith(repo + "\\", StringComparison.OrdinalIgnoreCase) &&
                    !exe.StartsWith(Path.GetDirectoryName(root) + "\\", StringComparison.OrdinalIgnoreCase)) continue;
                try {
                    var p = Process.GetProcessById(Convert.ToInt32(row["ProcessId"]));
                    if (p.SessionId == Process.GetCurrentProcess().SessionId) return p;
                } catch (ArgumentException) { }
            }
        }
        return null;
    }

    static IntPtr FindWindow(int pid) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, data) => {
            int owner;
            GetWindowThreadProcessId(h, out owner);
            if (owner != pid || GetWindowTextLength(h) == 0) return true;
            var name = new System.Text.StringBuilder(80);
            GetClassName(h, name, name.Capacity);
            if (name.ToString() != "Chrome_WidgetWin_1") return true;
            found = h;
            return !IsWindowVisible(h);
        }, IntPtr.Zero);
        return found;
    }

    static void Reveal(Process app, bool restore) {
        var timer = Stopwatch.StartNew();
        while (!app.HasExited && timer.ElapsedMilliseconds < 30000) {
            IntPtr h = FindWindow(app.Id);
            if (h != IntPtr.Zero) {
                // A cold launch may still be preparing a hidden window.
                // Let Electron show it when ready. Never minimize an active app.
                if (restore) {
                    if (IsIconic(h)) ShowWindowAsync(h, 9);
                    else if (!IsWindowVisible(h)) ShowWindowAsync(h, 5);
                }
                if (IsWindowVisible(h) && !IsIconic(h)) {
                    if (restore) SetForegroundWindow(h);
                    return;
                }
            }
            System.Threading.Thread.Sleep(150);
        }
        throw new Exception(app.HasExited ? "T3 exited during startup with code " + app.ExitCode :
            "T3 is running but its window did not open. Active sessions were left running.");
    }

    static void Pin(string root) {
        string file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                                   @".t3\userdata\desktop-settings.json");
        if (!File.Exists(file)) return;
        string raw = File.ReadAllText(file);
        var json = new JavaScriptSerializer();
        var settings = json.Deserialize<Dictionary<string,object>>(raw);
        string releasesRoot = Path.GetDirectoryName(root);
        string customT3Root = Path.GetDirectoryName(releasesRoot);
        string liveClient = Path.Combine(customT3Root, "live-client");
        string repo = File.ReadAllText(Path.Combine(root, "source.txt")).Trim();
        bool hasLiveClient = File.Exists(Path.Combine(liveClient, "index.html"));
        bool changed = false;
        foreach (string key in new [] {"customServer", "customFrontend"}) {
            if (!settings.ContainsKey(key)) continue;
            var entry = settings[key] as Dictionary<string,object>;
            if (entry == null || !entry.ContainsKey("directory")) continue;
            string old = (string)entry["directory"];
            string target = key == "customServer"
                ? Path.Combine(root, @"apps\server\dist")
                : (hasLiveClient ? liveClient : Path.Combine(root, @"apps\server\dist\client"));
            bool isManagedOld = old.StartsWith(releasesRoot + "\\", StringComparison.OrdinalIgnoreCase)
                || (key == "customFrontend" && old.Equals(liveClient, StringComparison.OrdinalIgnoreCase))
                || old.Equals(Path.Combine(repo,
                    key == "customServer" ? @"apps\server\dist" : @"apps\web\dist"), StringComparison.OrdinalIgnoreCase);
            if (old.Equals(target, StringComparison.OrdinalIgnoreCase) || !isManagedOld) continue;
            entry["directory"] = target;
            changed = true;
        }
        if (!changed) return;
        string temp = file + "." + Guid.NewGuid();
        File.WriteAllText(temp, json.Serialize(settings));
        if (File.ReadAllText(file) != raw) throw new IOException("Settings changed during launch. Please retry.");
        File.Replace(temp, file, temp + ".backup");
    }

    [STAThread]
    static int Main(string[] args) {
        // Serialize double clicks through the first visible window and settings migration.
        using (var gate = new System.Threading.Mutex(false, @"Local\T3CodeCustomLauncher")) {
            try {
                if (!gate.WaitOne(0)) return 0;
            } catch (System.Threading.AbandonedMutexException) { }
            try { return Launch(args); }
            finally { gate.ReleaseMutex(); }
        }
    }

    static int Launch(string[] args) {
        try {
            string root = @"SNAPSHOT_ROOT";
            var start = new ProcessStartInfo(Path.Combine(@"RUNTIME_ROOT", "electron.exe"), "dist-electron/main.cjs");
            start.WorkingDirectory = Path.Combine(root, @"apps\desktop");
            start.UseShellExecute = false;
            foreach (var key in new [] {"VITE_DEV_SERVER_URL","ELECTRON_RUN_AS_NODE","T3_HOME","T3CODE_HOME"})
                start.EnvironmentVariables.Remove(key);
            // Electron is interactive. Only its local server and that server's
            // descendants belong to the Compute job. Respect an explicit opt-out.
            if (!start.EnvironmentVariables.ContainsKey("T3_COMPUTE_GUARD")) {
                string supervisor = start.EnvironmentVariables["T3_COMPUTE_GUARD_EXE"] ??
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                        @"Projects\compute\tools\compute-pool\win-supervise.exe");
                if (File.Exists(supervisor)) {
                    start.EnvironmentVariables["T3_COMPUTE_GUARD_EXE"] = supervisor;
                    start.EnvironmentVariables["T3_COMPUTE_GUARD"] = "1";
                }
            }
            var existing = Existing(root);
            if (existing != null) {
                if (args.Length == 0) Reveal(existing, true);
                return 0;
            }
            Pin(root);
            if (args.Length == 1 && args[0] == "--prepare") return 0;
            Reveal(Process.Start(start), false);
            return 0;
        } catch (Exception error) {
            MessageBox.Show(error.Message, "Custom T3 launch failed");
            return 1;
        }
    }
}

