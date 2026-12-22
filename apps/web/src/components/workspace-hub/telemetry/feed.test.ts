// The limits that keep the Telemetry page from fetching more than it needs.
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { sectionSnapshot, telemetryPath, watchSection } from "./feed";

const asked: string[] = [];
let visibility: DocumentVisibilityState = "visible";
const events = new EventTarget();
const show = (state: DocumentVisibilityState) => {
  visibility = state;
  events.dispatchEvent(new Event("visibilitychange"));
};
const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.stubGlobal("document", {
    get visibilityState() {
      return visibility;
    },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    asked.push(url.search);
    return url.searchParams.get("have") === "a"
      ? new Response(null, { status: 204 })
      : Response.json({ rev: "a", full: { of: url.searchParams.get("project") ?? "all" } });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("asks once for everyone, no faster than the feed moves, and not at all unseen", async () => {
  const fleet = telemetryPath("");
  const stops = [watchSection(fleet, () => {}), watchSection(fleet, () => {})];
  await minutes(0);
  expect(asked).toEqual([""]);
  expect(sectionSnapshot(fleet).value).toEqual({ of: "all" });

  await vi.advanceTimersByTimeAsync(59_000);
  expect(asked).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(asked).toEqual(["", "?have=a"]);

  // Three "unchanged" answers in a row mean the loop has stopped, so it slows to five minutes.
  await minutes(2);
  expect(asked).toHaveLength(4);
  await minutes(10);
  expect(asked).toHaveLength(6);

  show("hidden");
  await minutes(10);
  expect(asked).toHaveLength(6);
  show("visible");
  await minutes(0);
  expect(asked).toHaveLength(7);

  // A project is read only while it is open.
  const close = watchSection(telemetryPath("Two Words & One"), () => {});
  await minutes(0);
  expect(asked.at(-1)).toBe("?project=Two+Words+%26+One");
  close();

  for (const stop of stops) stop();
  const before = asked.length;
  await minutes(30);
  expect(asked).toHaveLength(before);
});
