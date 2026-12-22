// What the wall-page checks measure in the browser. Each function is sent to the page as is, so
// none may use anything outside itself.

/** Runs in the browser: what is on screen, and how it is laid out. */
export function inspect() {
  const main = document.querySelector("main") ?? document.body;
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && el.checkVisibility();
  };
  const signals = [
    ...new Set(
      [...main.querySelectorAll('[data-signal][data-filled="true"]')]
        .filter(shown)
        .map((el) => el.dataset.signal),
    ),
  ];
  const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgba = (color) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3]));
  const backdrop = (el) => {
    const stack = [];
    for (let at = el; at; at = at.parentElement) {
      const c = rgba(getComputedStyle(at).backgroundColor);
      if (c[3] > 0) stack.push(c);
      if (c[3] >= 0.99) break;
    }
    let out = rgba(getComputedStyle(document.body).backgroundColor).slice(0, 3);
    for (const c of stack.toReversed()) out = over(c, out);
    return out;
  };
  const lum = ([r, g, b]) => {
    const f = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };

  // Only what is inside its scrollers right now counts as on screen.
  const clip = (el, rect) => {
    let { left, top, right, bottom } = rect;
    for (let at = el.parentElement; at; at = at.parentElement) {
      if (getComputedStyle(at).overflow === "visible") continue;
      const r = at.getBoundingClientRect();
      left = Math.max(left, r.left);
      top = Math.max(top, r.top);
      right = Math.min(right, r.right);
      bottom = Math.min(bottom, r.bottom);
    }
    left = Math.max(left, 0);
    top = Math.max(top, 0);
    right = Math.min(right, innerWidth);
    bottom = Math.min(bottom, innerHeight);
    return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : null;
  };

  const texts = [];
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    const text = node.textContent.trim();
    if (!text || el.closest("title, option, .sr-only") || !shown(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      const box = clip(node, rect);
      if (box) texts.push({ el, text, box });
    }
  }

  const contrast = [];
  for (const { el, text } of texts) {
    if (el.closest("button:disabled")) continue;
    const bg = backdrop(el);
    const fg = over(rgba(getComputedStyle(el).color), bg);
    const [hi, lo] = [lum(fg), lum(bg)].toSorted((a, b) => b - a);
    const ratio = (hi + 0.05) / (lo + 0.05);
    if (ratio < 3) contrast.push(`${text.slice(0, 40)} (${ratio.toFixed(1)}:1)`);
  }

  const overlap = [];
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i];
      const b = texts[j];
      if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      // A sticky header or a popover sits over scrolled rows on purpose.
      if (a.el.closest(".sticky, thead") !== b.el.closest(".sticky, thead")) continue;
      const x = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const y = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (x > 3 && y > 4) overlap.push(`${a.text.slice(0, 20)} × ${b.text.slice(0, 20)}`);
    }
  }

  // A label that ends in "…" still has to be mostly readable. A one-line summary that opens the
  // whole story on a click (a list row) is allowed to run out of room.
  const cut = [];
  for (const el of main.querySelectorAll("*")) {
    if (!shown(el) || !el.textContent.trim() || el.clientWidth === 0) continue;
    const style = getComputedStyle(el);
    if (style.overflowX !== "hidden" || el.scrollWidth <= el.clientWidth + 1) continue;
    if (el.closest(".sr-only, li")) continue;
    if (el.clientWidth / el.scrollWidth < 0.65) cut.push(el.textContent.trim().slice(0, 40));
  }

  // The largest blank rectangle in the content area, on a grid of 12px cells.
  const header = main.querySelector("header");
  const area = main.getBoundingClientRect();
  const top = header ? header.getBoundingClientRect().bottom : area.top;
  const CELL = 12;
  const cols = Math.floor((Math.min(area.right, innerWidth) - area.left) / CELL);
  const rows = Math.floor((Math.min(area.bottom, innerHeight) - top) / CELL);
  const ink = Array.from({ length: rows }, () => new Uint8Array(cols));
  const mark = (box) => {
    const x0 = Math.floor((box.left - area.left) / CELL);
    const x1 = Math.ceil((box.right - area.left) / CELL);
    const y0 = Math.floor((box.top - top) / CELL);
    const y1 = Math.ceil((box.bottom - top) / CELL);
    for (let y = Math.max(0, y0); y < Math.min(rows, y1); y++)
      ink[y].fill(1, Math.max(0, x0), Math.min(cols, x1));
  };
  for (const t of texts) mark(t.box);
  for (const el of main.querySelectorAll("svg, canvas, img, input, textarea, button, span")) {
    if (!shown(el)) continue;
    const drawn =
      /^(svg|canvas|img|input|textarea)$/i.test(el.tagName) ||
      rgba(getComputedStyle(el).backgroundColor)[3] > 0.02;
    const box = drawn && clip(el, el.getBoundingClientRect());
    if (box) mark(box);
  }
  let empty = 0;
  const heights = new Array(cols).fill(0);
  for (let y = 0; y < rows; y++) {
    const stack = [];
    for (let x = 0; x <= cols; x++) {
      if (x < cols) heights[x] = ink[y][x] ? 0 : heights[x] + 1;
      const h = x < cols ? heights[x] : 0;
      let start = x;
      while (stack.length && stack.at(-1)[1] >= h) {
        const [from, tall] = stack.pop();
        empty = Math.max(empty, tall * (x - from));
        start = from;
      }
      stack.push([start, h]);
    }
  }

  return {
    signals,
    text: main.innerText,
    contrast,
    overlap,
    cut,
    empty: empty / Math.max(1, rows * cols),
    sideways: document.documentElement.scrollWidth > innerWidth + 1,
    nodes: main.getElementsByTagName("*").length,
  };
}

/**
 * Runs in the browser: opens every "Show all" and walks every pane to its end, because the page
 * only lays out and draws what is near the screen. Returns everything it could show.
 */
export async function sweep() {
  const main = document.querySelector("main") ?? document.body;
  const frame = () =>
    new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  const signals = new Set();
  const words = [];
  const read = () => {
    for (const el of main.querySelectorAll('[data-signal][data-filled="true"]'))
      if (el.checkVisibility()) signals.add(el.dataset.signal);
    words.push(main.innerText);
  };
  for (const button of main.querySelectorAll("button"))
    if (/^Show all \d/.test(button.textContent.trim())) button.click();
  await frame();
  read();
  for (const box of main.querySelectorAll("*")) {
    if (box.scrollHeight <= box.clientHeight + 40) continue;
    if (!/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
    for (let top = 0; top < box.scrollHeight; top += box.clientHeight) {
      box.scrollTop = top;
      await frame();
      read();
    }
    box.scrollTop = 0;
  }
  return { signals: [...signals], text: words.join("\n") };
}

/** True once the page's words have stopped changing for a second. */
export function settled() {
  const length = document.querySelector("main")?.innerText.length ?? 0;
  const last = (window.__settle ??= { length: -1, at: performance.now() });
  if (length !== last.length) {
    Object.assign(last, { length, at: performance.now() });
    return false;
  }
  return length > 0 && performance.now() - last.at > 1000;
}
