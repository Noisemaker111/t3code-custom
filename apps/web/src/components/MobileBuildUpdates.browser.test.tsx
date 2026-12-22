import { fakeTimers } from "../../test/render";
import { expect, it, vi } from "vite-plus/test";
import { watchMobileBuild } from "./MobileBuildUpdates";

it("only switches to a complete new app while idle and suppresses reload loops", async () => {
  const script = document.createElement("script");
  script.type = "module";
  script.src = "/assets/index-old.js";
  const html = (entry: string) => {
    const response = new Response(null, { headers: { "Content-Type": "text/html" } });
    vi.spyOn(response, "text").mockResolvedValue(
      '<script type="module" src="/assets/index-' + entry + '.js"></script>',
    );
    return response;
  };
  const fetcher = vi.fn(async () => html("old"));
  const reload = vi.fn();
  using _timers = fakeTimers();

  sessionStorage.removeItem("t3code:pwa-reload");
  // Inert template script so no actual network request starts.
  const template = document.createElement("template");
  template.innerHTML = script.outerHTML;
  document.head.append(template.content);
  const stop = watchMobileBuild(reload, fetcher);
  try {
    await vi.advanceTimersByTimeAsync(6500);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    fetcher
      .mockResolvedValueOnce(html("fresh"))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10);
    expect(reload).not.toHaveBeenCalled();
    for (let n = 0; n < 2; n++) {
      fetcher
        .mockResolvedValueOnce(html("fresh"))
        .mockResolvedValueOnce(
          new Response(null, { headers: { "Content-Type": "text/javascript" } }),
        );
      window.dispatchEvent(new Event("pageshow"));
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(fetcher).toHaveBeenCalledTimes(7);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    stop?.();
    document.head.querySelector('script[src="/assets/index-old.js"]')?.remove();
    sessionStorage.removeItem("t3code:pwa-reload");
  }
});

it("retries a detected update once an active user becomes idle instead of dropping it", async () => {
  const script = document.createElement("script");
  script.type = "module";
  script.src = "/assets/index-old.js";
  const html = (entry: string) => {
    const response = new Response(null, { headers: { "Content-Type": "text/html" } });
    vi.spyOn(response, "text").mockResolvedValue(
      '<script type="module" src="/assets/index-' + entry + '.js"></script>',
    );
    return response;
  };
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    String(input) === "/"
      ? html("fresh")
      : new Response(null, { headers: { "Content-Type": "text/javascript" } }),
  );
  const reload = vi.fn();
  using _timers = fakeTimers();

  sessionStorage.removeItem("t3code:pwa-reload");
  const template = document.createElement("template");
  template.innerHTML = script.outerHTML;
  document.head.append(template.content);
  const stop = watchMobileBuild(reload, fetcher);
  try {
    // Touch activity right before the update check blocks immediate reload.
    window.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10);
    expect(reload).not.toHaveBeenCalled();

    // Once idle elapses (without waiting for the next 60s poll), the pending update reloads.
    await vi.advanceTimersByTimeAsync(5200);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    stop?.();
    document.head.querySelector('script[src="/assets/index-old.js"]')?.remove();
    sessionStorage.removeItem("t3code:pwa-reload");
  }
});

it("retries a pending update once an open dialog closes without waiting for the poll", async () => {
  const script = document.createElement("script");
  script.type = "module";
  script.src = "/assets/index-old.js";
  const html = (entry: string) => {
    const response = new Response(null, { headers: { "Content-Type": "text/html" } });
    vi.spyOn(response, "text").mockResolvedValue(
      '<script type="module" src="/assets/index-' + entry + '.js"></script>',
    );
    return response;
  };
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    String(input) === "/"
      ? html("fresh")
      : new Response(null, { headers: { "Content-Type": "text/javascript" } }),
  );
  const reload = vi.fn();
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  using _timers = fakeTimers();

  sessionStorage.removeItem("t3code:pwa-reload");
  const template = document.createElement("template");
  template.innerHTML = script.outerHTML;
  document.head.append(template.content);
  const stop = watchMobileBuild(reload, fetcher);
  try {
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(5200);
    expect(reload).not.toHaveBeenCalled();

    dialog.remove();
    await vi.advanceTimersByTimeAsync(300);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    stop?.();
    dialog.remove();
    document.head.querySelector('script[src="/assets/index-old.js"]')?.remove();
    sessionStorage.removeItem("t3code:pwa-reload");
  }
});

it("retries a pending update once the reload cooldown elapses", async () => {
  const script = document.createElement("script");
  script.type = "module";
  script.src = "/assets/index-old.js";
  const html = (entry: string) => {
    const response = new Response(null, { headers: { "Content-Type": "text/html" } });
    vi.spyOn(response, "text").mockResolvedValue(
      '<script type="module" src="/assets/index-' + entry + '.js"></script>',
    );
    return response;
  };
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    String(input) === "/"
      ? html("fresh")
      : new Response(null, { headers: { "Content-Type": "text/javascript" } }),
  );
  const reload = vi.fn();
  using _timers = fakeTimers();
  const baseTime = 1_700_000_000_000;
  vi.setSystemTime(baseTime);

  sessionStorage.setItem("t3code:pwa-reload", String(baseTime - 100_000));
  const template = document.createElement("template");
  template.innerHTML = script.outerHTML;
  document.head.append(template.content);
  const stop = watchMobileBuild(reload, fetcher);
  try {
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(5200);
    expect(reload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(15_200);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    stop?.();
    document.head.querySelector('script[src="/assets/index-old.js"]')?.remove();
    sessionStorage.removeItem("t3code:pwa-reload");
  }
});
