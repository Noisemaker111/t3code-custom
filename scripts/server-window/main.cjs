// The "T3 Code" app on Jon's PC: one window onto the T3 that runs on dev-box. It starts no server of its own.
// It uses the loopback link the "vps T3 tunnel" task keeps open, and pairs itself over ssh when the server asks.
const { app, BrowserWindow, Menu, session, shell } = require("electron");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const SERVER = "http://127.0.0.1:3776";
const testShot = process.env.T3_WINDOW_TEST_SHOT;
app.setPath(
  "userData",
  process.env.T3_WINDOW_DATA || path.join(process.env.LOCALAPPDATA, "T3ServerWindow"),
);
app.setAppUserModelId("Jon.T3Code.Server");

const isServer = (url) => {
  try {
    return new URL(url).origin === SERVER;
  } catch {
    return false;
  }
};

let win;
let pairing = false;
let pairTries = 0;

const notice = (text) =>
  win.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(`<title>T3 Code</title><body style="background:#111;color:#ddd;font:16px Segoe UI;display:grid;place-items:center;height:96vh">${text}`)}`,
  );

function pair() {
  if (pairing) return;
  if (pairTries >= 3)
    return void notice("The server would not pair this PC. Tell Claude: T3 window pairing failed.");
  pairing = true;
  pairTries += 1;
  execFile(
    "ssh.exe",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "t3",
      "~/.local/bin/t3 pair --ttl 5m --label 'Jon PC app'",
    ],
    { windowsHide: true, timeout: 30000 },
    (_error, out) => {
      pairing = false;
      const token = /^Token: ([A-Z0-9]+)$/m.exec(out || "")?.[1];
      // From /pair itself, adding only a token would not reload the page, and it reads the token at load.
      if (token)
        win.loadURL("about:blank").then(() => win.loadURL(`${SERVER}/pair#token=${token}`));
      else setTimeout(pair, 3000);
    },
  );
}

const onUrl = (url) => {
  if (!isServer(url)) return;
  const { pathname, hash } = new URL(url);
  if (pathname === "/pair" && !hash.includes("token="))
    setTimeout(
      () => {
        // The page drops the token from its address while it is being used, so ask again only if it stays here.
        if (!win.isDestroyed() && new URL(win.webContents.getURL()).pathname === "/pair") pair();
      },
      pairTries === 0 ? 0 : 8000,
    );
  else if (pathname !== "/pair") pairTries = 0;
};

function open() {
  const file = path.join(app.getPath("userData"), "window.json");
  let bounds = { width: 1400, height: 900 };
  try {
    bounds = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  win = new BrowserWindow({
    ...bounds,
    show: false,
    title: "T3 Code",
    icon: path.join(__dirname, "icon.ico"),
    backgroundColor: "#111111",
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  if (!testShot) win.once("ready-to-show", () => win.show());
  win.on("close", () => fs.writeFileSync(file, JSON.stringify(win.getNormalBounds())));
  const web = win.webContents;
  web.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  web.on("will-navigate", (event, url) => {
    if (isServer(url)) return;
    event.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });
  web.on("did-navigate", (_event, url) => onUrl(url));
  web.on("did-navigate-in-page", (_event, url, main) => main && onUrl(url));
  web.on("did-fail-load", (_event, code, _text, url, main) => {
    if (!main || code === -3 || !isServer(url)) return;
    notice("Connecting to the server…");
    setTimeout(() => win.isDestroyed() || win.loadURL(SERVER), 3000);
  });
  win.loadURL(SERVER);
  if (testShot)
    setTimeout(
      async () => {
        fs.writeFileSync(testShot, (await web.capturePage()).toPNG());
        console.log(JSON.stringify({ url: web.getURL().split("#")[0], title: win.getTitle() }));
        app.quit();
      },
      Number(process.env.T3_WINDOW_TEST_MS || 25000),
    );
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.on("window-all-closed", () => app.quit());
  app.whenReady().then(() => {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: "editMenu" },
        {
          label: "View",
          submenu: [
            { role: "reload" },
            { role: "resetZoom" },
            { role: "zoomIn" },
            { role: "zoomOut" },
            { role: "togglefullscreen" },
          ],
        },
      ]),
    );
    const wanted = new Set([
      "notifications",
      "media",
      "clipboard-read",
      "clipboard-sanitized-write",
      "fullscreen",
    ]);
    session.defaultSession.setPermissionRequestHandler((contents, permission, done) =>
      done(isServer(contents.getURL()) && wanted.has(permission)),
    );
    open();
  });
}
