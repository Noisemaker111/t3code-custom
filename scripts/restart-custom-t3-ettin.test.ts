// oxlint-disable effecttsgo/node-builtin-import -- Drives the restart script's PowerShell Ettin helper against a fake install.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const helper = NodePath.resolve(import.meta.dirname, "restart-custom-t3-ettin.ps1");

function runHelper(command: string): string {
  const result = NodeChildProcess.spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `. '${helper}'; ${command}`],
    { encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")("restart Ettin lookup", () => {
  // Ettin's swap-daemon installs into %LOCALAPPDATA%\Ettin\installs; the old fixed dist path never serves.
  it("finds live Ettin in its versioned install and only upgrades to a newer build", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-restart-ettin-"));
    try {
      const install = NodePath.join(root, "Ettin", "installs", "20261221104332-bb60f47c");
      const live = NodePath.join(install, "ettin-serve.exe");
      const older = NodePath.join(root, "older.exe");
      const newer = NodePath.join(root, "newer.exe");
      await NodeFSP.mkdir(install, { recursive: true });
      await NodeFSP.writeFile(live, "live build");
      await NodeFSP.writeFile(older, "older build");
      await NodeFSP.writeFile(newer, "newer build");
      // Build times as epoch seconds: older 09:12Z, live 15:42Z, newer 18:00Z.
      await NodeFSP.utimes(older, 1797844320, 1797844320);
      await NodeFSP.utimes(live, 1797867720, 1797867720);
      await NodeFSP.utimes(newer, 1797876000, 1797876000);

      const taskArgs = `--headless ${live} --port 47842 --model ${install}\\assets\\model.onnx`;
      expect(runHelper(`Get-EttinTaskExe '${taskArgs}'`)).toBe(live);
      expect(runHelper(`Get-EttinUpgradeState '${root}'`)).toBe(
        NodePath.join(root, "Ettin", "installs", "previous-upgrade.json"),
      );
      expect(runHelper(`Get-EttinSwapPlan '${live}' '${live}'`)).toBe("installed");
      expect(runHelper(`Get-EttinSwapPlan '${live}' '${older}'`)).toBe("older");
      expect(runHelper(`Get-EttinSwapPlan '${live}' '${newer}'`)).toBe("upgrade");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
