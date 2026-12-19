import { useEffect } from "react";
import { isElectron } from "../env";
import { useJonLabEnabled } from "../hooks/useJonLabs";
import { safeReloadWindow } from "../lib/reloadSnapshot";

const entrySelector = 'script[type="module"][src^="/assets/index-"]';
const guardKey = "t3code:pwa-reload";

export function entryPath(root: ParentNode) {
  const path = root.querySelector(entrySelector)?.getAttribute("src");
  return path && /^\/assets\/index-[\w-]+\.js$/.test(path) ? path : null;
}

export function watchMobileBuild(reload: () => void, request: typeof fetch = fetch) {
  const current = entryPath(document);
  if (!current) return;
  let checking = false;
  let disposed = false;
  let lastActivity = Date.now();
  const activity = () => {
    lastActivity = Date.now();
  };
  const check = async () => {
    if (checking || disposed || document.hidden || !navigator.onLine) return;
    checking = true;
    try {
      const response = await request("/", {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return;
      const next = entryPath(new DOMParser().parseFromString(await response.text(), "text/html"));
      if (!next || next === current || disposed) return;
      // A deploy may publish the entry before its bundle is reachable.
      const asset = await request(next, {
        method: "HEAD",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!asset.ok || !asset.headers.get("content-type")?.includes("javascript")) return;
      if (
        disposed ||
        document.hidden ||
        Date.now() - lastActivity < 5000 ||
        document.querySelector('[role="dialog"],[role="listbox"],[role="menu"]') ||
        document.activeElement?.matches('input:focus,textarea:focus,[contenteditable="true"]:focus')
      )
        return;
      const now = Date.now();
      if (now - Number(sessionStorage.getItem(guardKey)) < 120000) return;
      sessionStorage.setItem(guardKey, String(now));
      reload();
    } catch {
      // Offline, auth redirects and interrupted deployments leave this session usable.
    } finally {
      checking = false;
    }
  };
  const controller = new AbortController();
  const options = { signal: controller.signal, passive: true, capture: true };
  for (const event of ["input", "pointerdown", "keydown", "touchmove"])
    window.addEventListener(event, activity, options);
  for (const event of ["online", "pageshow", "focus"])
    window.addEventListener(event, check, options);
  document.addEventListener("visibilitychange", check, options);
  const interval = window.setInterval(check, 60000);
  const first = window.setTimeout(check, 6000);
  return () => {
    disposed = true;
    controller.abort();
    window.clearInterval(interval);
    window.clearTimeout(first);
  };
}

export function MobileBuildUpdates() {
  const enabled = useJonLabEnabled("mobile-build-updates");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to browser resume and network events for installed clients
  useEffect(() => {
    if (!enabled || isElectron || !import.meta.env.PROD) return;
    if (
      !window.matchMedia("(display-mode: standalone), (pointer: coarse)").matches &&
      !(navigator as Navigator & { standalone?: boolean }).standalone
    )
      return;
    return watchMobileBuild(safeReloadWindow);
  }, [enabled]);
  return null;
}
