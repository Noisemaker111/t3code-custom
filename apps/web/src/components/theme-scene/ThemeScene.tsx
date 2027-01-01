// A theme asks for a living backdrop by setting `--theme-scene` on `:root` in its CSS.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { subscribeThemeCss } from "../../themeCss";
import { startMidnightCity } from "./midnightCity";
import { readLocalWeather } from "./weather";

const WEATHER_REFRESH_MS = 10 * 60_000;

function subscribe(listener: () => void): () => void {
  const stopCss = subscribeThemeCss(listener);
  // Light and dark switch by class, with the CSS unchanged.
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributeFilter: ["class"] });
  return () => {
    stopCss();
    observer.disconnect();
  };
}

const readScene = () =>
  getComputedStyle(document.documentElement).getPropertyValue("--theme-scene").trim();

export function ThemeScene() {
  const scene = useSyncExternalStore(subscribe, readScene, () => "");
  return scene === "midnight-city" ? <MidnightCity /> : null;
}

function MidnightCity() {
  const backdrop = useRef<HTMLCanvasElement>(null);
  const [overlay, setOverlay] = useState<HTMLCanvasElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the canvas loop, window listeners and weather timer while mounted
  useEffect(() => {
    if (!backdrop.current || !overlay) return;
    const city = startMidnightCity(backdrop.current, overlay);
    const controller = new AbortController();
    const refresh = () =>
      readLocalWeather(controller.signal).then(city.setWeather, (error: unknown) => {
        if (!controller.signal.aborted) console.warn("Local weather unavailable", error);
      });
    void refresh();
    const timer = window.setInterval(refresh, WEATHER_REFRESH_MS);
    return () => {
      window.clearInterval(timer);
      controller.abort();
      city.stop();
    };
  }, [overlay]);

  return (
    <>
      <canvas
        ref={backdrop}
        aria-hidden
        className="pointer-events-none absolute inset-0 -z-1 size-full"
      />
      {createPortal(
        <canvas
          ref={setOverlay}
          aria-hidden
          className="pointer-events-none fixed inset-0 z-9999 h-screen w-screen"
        />,
        document.body,
      )}
    </>
  );
}
