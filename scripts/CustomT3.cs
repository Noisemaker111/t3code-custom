using System;
using System.IO;
using System.Diagnostics;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using System.Windows.Forms;

class CustomT3 {
    static void Pin(string root) {
        string file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                                   @".t3\userdata\desktop-settings.json");
        if (!File.Exists(file)) return;
        string raw = File.ReadAllText(file);
        var json = new JavaScriptSerializer();
        var settings = json.Deserialize<Dictionary<string,object>>(raw);
        bool changed = false;
        foreach (string key in new [] {"customServer", "customFrontend"}) {
            if (!settings.ContainsKey(key)) continue;
            var entry = settings[key] as Dictionary<string,object>;
            if (entry == null || !entry.ContainsKey("directory")) continue;
            string old = (string)entry["directory"];
            string target = Path.Combine(root, key == "customServer" ? @"apps\server\dist" : @"apps\server\dist\client");
            if (old == target || !(old.StartsWith(Path.GetDirectoryName(root) + "\\", StringComparison.OrdinalIgnoreCase)
                || old.Equals(Path.Combine(File.ReadAllText(Path.Combine(root,"source.txt")).Trim(),
                    key == "customServer" ? @"apps\server\dist" : @"apps\web\dist"), StringComparison.OrdinalIgnoreCase))) continue;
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
        try {
            string root = @"SNAPSHOT_ROOT";
            var start = new ProcessStartInfo(Path.Combine(root, @"runtime\electron.exe"), "dist-electron/main.cjs");
            start.WorkingDirectory = Path.Combine(root, @"apps\desktop");
            start.UseShellExecute = false;
            foreach (var key in new [] {"VITE_DEV_SERVER_URL","ELECTRON_RUN_AS_NODE","T3_HOME"})
                start.EnvironmentVariables.Remove(key);
            Pin(root);
            if (args.Length == 1 && args[0] == "--prepare") return 0;
            // T3's profile lock forwards repeat launches to the existing window.
            // Losing the profile lock interrupts Effect with exit code 130.
            var app = Process.Start(start);
            if (app.WaitForExit(12000) && app.ExitCode != 0 && app.ExitCode != 130)
                throw new Exception("T3 exited during startup with code " + app.ExitCode);
            return 0;
        } catch (Exception error) {
            MessageBox.Show(error.Message, "Custom T3 launch failed");
            return 1;
        }
    }
}

