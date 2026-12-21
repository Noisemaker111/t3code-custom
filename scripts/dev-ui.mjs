import { spawn } from "node:child_process";

const port = process.env.PORT?.trim() || "5734";
const env = {
  ...process.env,
  PORT: port,
  VITE_HOSTED_APP_CHANNEL: process.env.VITE_HOSTED_APP_CHANNEL?.trim() || "nightly",
  T3CODE_PORT: "",
  VITE_HTTP_URL: "",
  VITE_WS_URL: "",
};

const cmd = process.platform === "win32" ? "corepack.cmd" : "corepack";
const args = ["pnpm", "--filter", "@t3tools/web", "exec", "vp", "dev", "--bypass-lock"];

console.log(
  `[dev:ui] Starting T3 Code Nightly UI (no-auth hosted-static mode) on http://127.0.0.1:${port}`,
);
const child = spawn(cmd, args, { stdio: "inherit", env, shell: process.platform === "win32" });
child.on("exit", (code) => process.exit(code ?? 0));
