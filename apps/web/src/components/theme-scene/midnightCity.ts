// The "midnight-city" theme scene: a town under fireworks that follows the local weather, with
// things to click. `backdrop` sits behind the conversation; `overlay` covers the window for the
// sparkler and the midnight show, and never takes the pointer.

import type { SceneWeather } from "./weather";

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  color: string;
  size: number;
}

interface Rocket {
  x: number;
  y: number;
  targetY: number;
  color: string;
}

interface House {
  x: number;
  width: number;
  height: number;
  roof: number;
  color: string;
  lit: boolean;
  /** Seconds left of somebody waving from the window. */
  waving: number;
}

const COLORS = ["#f2cd74", "#78d6ff", "#ff6fae", "#cfd8ea", "#8dffb0", "#ffa24c"];
const CONTROLS =
  'button, a, input, textarea, select, summary, label, [contenteditable="true"], [role="button"], [data-timeline-row-kind], [data-slot="composer-host"], [data-thread-details-card]';
const GROUND = 26;
/** The ball comes down over the last minute of the year. */
const DROP_MS = 60_000;
const REHEARSAL_MS = 10_000;

const random = (from: number, to: number) => from + Math.random() * (to - from);
const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(Math.random() * values.length)]!;

function nextMidnight(now: number): number {
  const date = new Date(now);
  date.setHours(24, 0, 0, 0);
  return date.getTime();
}

export function startMidnightCity(
  backdrop: HTMLCanvasElement,
  overlay: HTMLCanvasElement,
): { setWeather: (weather: SceneWeather | null) => void; stop: () => void } {
  const view = backdrop.ownerDocument.defaultView!;
  const context = backdrop.getContext("2d")!;
  const top = overlay.getContext("2d")!;
  const still = view.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let weather: SceneWeather | null = null;
  let width = 0;
  let height = 0;
  let houses: House[] = [];
  let skyline: Array<{ x: number; width: number; height: number }> = [];
  const rockets: Rocket[] = [];
  const sparks: Particle[] = [];
  const flakes = Array.from({ length: 260 }, () => ({
    x: Math.random(),
    y: Math.random(),
    speed: random(0.4, 1),
  }));
  const stars = Array.from({ length: 140 }, () => ({ x: Math.random(), y: Math.random() * 0.7 }));
  let bubble: { x: number; y: number; text: string; left: number } | null = null;
  let moonParty = 0;
  let snowmanHat = 0;
  let cat = { x: -60, jumping: 0 };
  let ufo = { x: -100, wait: random(20, 60) };
  let nextShot = 1;
  /** Seconds the bottle rocket's fuse has left; negative while the bottle stands empty. */
  let fuse: number | null = null;
  let bottleRocket: { x: number; y: number } | null = null;
  let holding = false;
  /** False until the sparkler's first move, so a new stroke does not join the last one. */
  let drawing = false;
  let pointer = { x: 0, y: 0 };
  const trail: Array<{ x: number; y: number; age: number; joined: boolean }> = [];
  let midnight = nextMidnight(Date.now());
  let finale = 0;
  let finaleTitle = "";
  /** When a run-through started by clicking the ball ends, or null. */
  let rehearsal: number | null = null;
  const confetti = Array.from({ length: 170 }, () => ({
    x: Math.random(),
    y: Math.random(),
    speed: random(0.08, 0.22),
    color: pick(COLORS),
  }));

  /** Where the town stands: the bottom edge, or the top of a composer docked over it. */
  let floor = 0;
  const groundY = () => floor;
  const bottle = () => ({ x: Math.max(40, width * 0.07), y: groundY() });
  const sparklerHome = () => ({ x: width - Math.max(44, width * 0.07), y: groundY() });
  const moon = () => ({ x: Math.max(44, width * 0.1), y: Math.max(54, height * 0.12) });
  const snowman = () => ({ x: width * 0.19, y: groundY() });
  const pole = () => ({ x: width - Math.max(46, width * 0.07), top: Math.max(70, height * 0.16) });

  const build = () => {
    skyline = [];
    for (let x = -10; x < width;) {
      const w = random(40, 100);
      skyline.push({ x, width: w, height: random(height * 0.12, height * 0.3) });
      x += w + random(0, 6);
    }
    houses = [];
    for (let x = width * 0.22; x < width * 0.86;) {
      const w = random(54, 92);
      houses.push({
        x,
        width: w,
        height: random(38, 66),
        roof: random(22, 36),
        color: pick(["#1b2147", "#241c3f", "#17294a", "#2a1d38"]),
        lit: Math.random() < 0.7,
        waving: 0,
      });
      x += w + random(12, 40);
    }
  };

  const burst = (x: number, y: number, color: string, power = 1) => {
    const count = Math.round(70 * power);
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2 + random(-0.05, 0.05);
      const speed = random(40, 130) * power;
      sparks.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        age: 0,
        life: random(0.9, 1.8),
        color,
        size: random(1.2, 2.4),
      });
    }
  };

  const launch = (x: number, targetY: number) =>
    rockets.push({ x, y: groundY(), targetY, color: pick(COLORS) });

  const say = (x: number, y: number, text: string) => (bubble = { x, y, text, left: 2.2 });

  const newYearNext = () =>
    new Date(midnight).getMonth() === 0 && new Date(midnight).getDate() === 1;

  const click = (x: number, y: number): boolean => {
    const near = (at: { x: number; y: number }, dx: number, dy: number) =>
      Math.abs(x - at.x) < dx && y < at.y + 14 && y > at.y - dy;
    if (Math.hypot(x - pole().x, y - pole().top) < 30) {
      // Not when the real one is about to start.
      if (rehearsal === null && midnight - Date.now() > DROP_MS + REHEARSAL_MS) {
        rehearsal = Date.now() + REHEARSAL_MS;
        finale = 0;
      }
    } else if (near(bottle(), 26, 80)) {
      if (fuse === null) {
        fuse = 1.8;
        say(bottle().x + 20, groundY() - 90, "fssss…");
      }
    } else if (near(sparklerHome(), 26, 70)) {
      holding = true;
      drawing = false;
    } else if (near(snowman(), 26, 70)) {
      snowmanHat = 2.5;
      say(snowman().x, groundY() - 96, "Hey! My hat!");
    } else if (Math.hypot(x - moon().x, y - moon().y) < 30) {
      moonParty = 6;
      say(moon().x + 60, moon().y + 46, "Party time");
    } else if (Math.abs(x - cat.x) < 24 && Math.abs(y - (groundY() - 8)) < 24) {
      cat.jumping = 0.8;
      say(cat.x, groundY() - 60, "MRRROW!");
    } else if (Math.abs(x - ufo.x) < 30 && Math.abs(y - height * 0.18) < 22) {
      say(ufo.x, height * 0.18 + 34, "you saw nothing");
      ufo.x = width + 200;
    } else {
      const house = houses.find(
        (h) => x > h.x && x < h.x + h.width && y > groundY() - h.height - h.roof,
      );
      if (house) {
        house.lit = true;
        house.waving = 3;
        say(
          house.x + house.width / 2,
          groundY() - house.height - house.roof - 16,
          pick(["Happy New Year!", "Keep it down!", "Is it midnight yet?", "Cheers!"]),
        );
      } else if (y < height * 0.62) {
        const spark = sparks.find((p) => Math.hypot(p.x - x, p.y - y) < 14);
        if (spark) burst(x, y, spark.color, 1.6);
        else burst(x, y, pick(COLORS));
      } else {
        return false;
      }
    }
    return true;
  };

  const local = (event: PointerEvent) => {
    const box = backdrop.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  // The composer's overlay covers the whole conversation from beside it, so the whole chat counts.
  const reaches = (target: Element) =>
    (backdrop.closest("[data-chat-canvas]") ?? backdrop.parentElement!).contains(target) &&
    !target.closest(CONTROLS);
  let pointing = false;
  const onDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (holding) {
      holding = false;
      return;
    }
    if (!reaches(event.target as Element)) return;
    const at = local(event);
    // Stops the click from starting a text selection under a dragged sparkler.
    if (click(at.x, at.y)) event.preventDefault();
  };
  const onMove = (event: PointerEvent) => {
    pointer = { x: event.clientX, y: event.clientY };
    const at = local(event);
    const over =
      !holding &&
      reaches(event.target as Element) &&
      ([bottle(), sparklerHome(), snowman()].some(
        (spot) => Math.abs(at.x - spot.x) < 26 && at.y < spot.y + 14 && at.y > spot.y - 70,
      ) ||
        Math.hypot(at.x - pole().x, at.y - pole().top) < 30);
    if (over !== pointing) {
      pointing = over;
      view.document.body.style.cursor = over ? "pointer" : "";
    }
    if (holding) {
      trail.push({ ...pointer, age: 0, joined: drawing });
      drawing = true;
    }
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") holding = false;
  };
  // A finger drawing with the sparkler must not scroll the page away from under it.
  const onTouchMove = (event: TouchEvent) => {
    if (holding) event.preventDefault();
  };
  view.addEventListener("touchmove", onTouchMove, { passive: false });
  view.addEventListener("pointerdown", onDown);
  view.addEventListener("pointermove", onMove);
  view.addEventListener("keydown", onKey);

  const fit = () => {
    const ratio = Math.min(view.devicePixelRatio || 1, 1.5);
    const box = backdrop.getBoundingClientRect();
    if (box.width !== width || box.height !== height) {
      width = box.width;
      height = box.height;
      backdrop.width = width * ratio;
      backdrop.height = height * ratio;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      build();
    }
    if (overlay.width !== Math.round(view.innerWidth * ratio)) {
      overlay.width = Math.round(view.innerWidth * ratio);
    }
    if (overlay.height !== Math.round(view.innerHeight * ratio)) {
      overlay.height = Math.round(view.innerHeight * ratio);
    }
    top.setTransform(ratio, 0, 0, ratio, 0, 0);
    const composer = backdrop.ownerDocument
      .querySelector('[data-slot="composer-host"]')
      ?.getBoundingClientRect();
    const docked = composer ? composer.top - box.top : 0;
    floor = docked > height * 0.55 && docked < height ? docked - GROUND / 2 : height - GROUND;
  };

  const disc = (x: number, y: number, radius: number, color: string) => {
    context.fillStyle = color;
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
  };
  const polygon = (color: string, points: ReadonlyArray<readonly [number, number]>) => {
    context.fillStyle = color;
    context.beginPath();
    for (const [x, y] of points) context.lineTo(x, y);
    context.fill();
  };

  const drawBall = (
    on: CanvasRenderingContext2D,
    x: number,
    y: number,
    radius: number,
    time: number,
  ) => {
    const glow = on.createRadialGradient(x, y, radius * 0.4, x, y, radius * 2.6);
    glow.addColorStop(0, "rgba(255, 231, 168, 0.55)");
    glow.addColorStop(1, "rgba(255, 231, 168, 0)");
    on.fillStyle = glow;
    on.fillRect(x - radius * 2.6, y - radius * 2.6, radius * 5.2, radius * 5.2);
    on.save();
    on.beginPath();
    on.arc(x, y, radius, 0, Math.PI * 2);
    on.clip();
    const tile = radius / 4;
    for (let row = -4; row < 4; row++) {
      for (let column = -5; column < 5; column++) {
        const shine = Math.sin(time * 5 + row * 2.3 + column * 1.7);
        const hue = COLORS[Math.abs(row * 3 + column + Math.floor(time * 2)) % COLORS.length]!;
        on.fillStyle = shine > 0.55 ? "#ffffff" : shine > -0.2 ? hue : "#8f9ac4";
        on.fillRect(x + column * tile + ((time * 9) % tile), y + row * tile, tile - 1, tile - 1);
      }
    }
    const shade = on.createRadialGradient(x - radius / 3, y - radius / 3, 0, x, y, radius);
    shade.addColorStop(0, "rgba(255, 255, 255, 0.35)");
    shade.addColorStop(1, "rgba(10, 12, 40, 0.5)");
    on.fillStyle = shade;
    on.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    on.restore();
  };

  /** Hours, minutes and seconds in their own boxes across the top. */
  const drawClock = (left: number) => {
    const total = Math.max(0, Math.ceil(left / 1000));
    const parts = [
      [Math.floor(total / 3600), "HRS"],
      [Math.floor(total / 60) % 60, "MIN"],
      [total % 60, "SEC"],
    ] as const;
    context.textAlign = "center";
    parts.forEach(([value, label], index) => {
      const x = width / 2 + (index - 1) * 52;
      context.fillStyle = "rgba(20, 24, 52, 0.92)";
      context.beginPath();
      context.roundRect(x - 23, 5, 46, 38, 7);
      context.fill();
      context.strokeStyle = "rgba(242, 205, 116, 0.6)";
      context.lineWidth = 1;
      context.stroke();
      context.fillStyle = "#ffe7a8";
      context.font = "700 20px sans-serif";
      context.fillText(String(value).padStart(2, "0"), x, 28);
      context.font = "600 8px sans-serif";
      context.fillStyle = "#a3acca";
      context.fillText(label, x, 39);
    });
  };

  const drawTown = (time: number) => {
    const ground = groundY();
    for (const tower of skyline) {
      context.fillStyle = "#10142f";
      context.fillRect(tower.x, ground - tower.height, tower.width, tower.height);
      context.fillStyle = "#8e9ac4";
      context.fillRect(tower.x, ground - tower.height - 2, tower.width, 3);
      context.fillStyle = "rgba(242, 205, 116, 0.28)";
      for (let y = ground - tower.height + 12; y < ground - 40; y += 22) {
        for (let x = tower.x + 9; x < tower.x + tower.width - 9; x += 17) {
          if ((Math.floor(x * 7 + y * 13) & 7) < 2) context.fillRect(x, y, 4, 6);
        }
      }
    }
    for (const house of houses) {
      const eave = ground - house.height;
      const middle = house.x + house.width / 2;
      const peak = eave - house.roof;
      context.fillStyle = "#0b0e22";
      context.fillRect(house.x + house.width * 0.72, peak + 6, 9, house.roof);
      for (let puff = 0; puff < 3; puff++) {
        const rise = (time * 12 + puff * 16 + house.x) % 48;
        disc(
          house.x + house.width * 0.72 + 4 + rise * 0.15 * (1 + (weather?.wind ?? 0) / 10),
          peak - rise,
          3 + rise / 10,
          `rgba(190, 198, 225, ${0.22 * (1 - rise / 48)})`,
        );
      }
      context.fillStyle = house.color;
      context.fillRect(house.x, eave, house.width, house.height);
      polygon("#0b0e22", [
        [house.x - 7, eave],
        [middle, peak],
        [house.x + house.width + 7, eave],
      ]);
      polygon("#e8eefc", [
        [house.x - 8, eave + 1],
        [middle, peak - 4],
        [house.x + house.width + 8, eave + 1],
        [house.x + house.width - 4, eave - 1],
        [middle + 10, peak + 12],
        [middle, peak + 7],
        [middle - 12, peak + 13],
        [house.x + 5, eave - 2],
      ]);
      context.fillStyle = "#e8eefc";
      context.fillRect(house.x + house.width * 0.72 - 2, peak + 3, 13, 5);
      context.fillStyle = house.lit ? "#ffd98a" : "#080a18";
      context.fillRect(house.x + 10, eave + 10, 17, 15);
      context.fillStyle = "#080a18";
      context.fillRect(house.x + house.width - 24, ground - 24, 14, 24);
      if (house.waving > 0) {
        disc(house.x + 18, eave + 17, 4, "#3a2a20");
        context.fillStyle = "#3a2a20";
        context.fillRect(house.x + 13, eave + 20, 10, 5);
        context.fillRect(house.x + 23, eave + 13 + Math.sin(time * 12) * 3, 3, 9);
      }
    }
  };

  const drawSnowman = () => {
    const { x, y } = snowman();
    disc(x, y - 14, 17, "#f5f8ff");
    disc(x, y - 39, 12, "#f5f8ff");
    disc(x, y - 56, 9, "#f5f8ff");
    disc(x - 3, y - 58, 1.4, "#111");
    disc(x + 3, y - 58, 1.4, "#111");
    polygon("#ffa24c", [
      [x, y - 55],
      [x + 12, y - 53],
      [x, y - 51],
    ]);
    const hop = snowmanHat > 0 ? Math.sin((1 - snowmanHat / 2.5) * Math.PI) * 46 : 0;
    context.fillStyle = "#05060f";
    context.fillRect(x - 11, y - 66 - hop, 22, 3);
    context.fillRect(x - 7, y - 78 - hop, 14, 13);
  };

  const drawGround = (time: number) => {
    const ground = groundY();
    context.fillStyle = "#dfe7fa";
    context.beginPath();
    const base = Math.min(height, ground + GROUND);
    context.moveTo(0, base);
    for (let x = 0; x <= width + 24; x += 24) {
      context.lineTo(x, ground + Math.sin(x / 61) * 4 + Math.sin(x / 17) * 1.5);
    }
    context.lineTo(width, base);
    context.fill();

    drawSnowman();

    const b = bottle();
    context.fillStyle = "rgba(90, 210, 150, 0.75)";
    context.fillRect(b.x - 8, b.y - 24, 16, 26);
    context.fillRect(b.x - 3, b.y - 36, 6, 13);
    if (fuse === null || fuse > 0) {
      context.strokeStyle = "#c9a36a";
      context.lineWidth = 2;
      context.beginPath();
      context.moveTo(b.x, b.y - 30);
      context.lineTo(b.x, b.y - 58);
      context.stroke();
      context.fillStyle = "#ff4757";
      context.fillRect(b.x - 4, b.y - 70, 8, 16);
      polygon("#f2cd74", [
        [b.x - 6, b.y - 70],
        [b.x, b.y - 80],
        [b.x + 6, b.y - 70],
      ]);
      if (fuse !== null) disc(b.x + random(-3, 3), b.y - 50 + random(-3, 3), 3, "#fff3b0");
    }

    if (!holding) {
      const s = sparklerHome();
      context.strokeStyle = "#aab3cf";
      context.lineWidth = 2;
      context.beginPath();
      context.moveTo(s.x, s.y + 4);
      context.lineTo(s.x - 12, s.y - 46);
      context.stroke();
      disc(s.x - 12, s.y - 46, 3 + Math.sin(time * 5), "#fff3b0");
      context.fillStyle = "#f2cd74";
      context.font = "11px sans-serif";
      context.textAlign = "center";
      context.fillText("grab me", s.x - 10, s.y - 58);
    }

    if (cat.x > -40 && cat.x < width + 40) {
      const y = ground - 8 - Math.sin((cat.jumping / 0.8) * Math.PI) * 44;
      context.fillStyle = "#05060f";
      context.fillRect(cat.x - 11, y - 4, 20, 10);
      disc(cat.x + 11, y - 7, 7, "#05060f");
      polygon("#05060f", [
        [cat.x + 5, y - 10],
        [cat.x + 7, y - 20],
        [cat.x + 12, y - 12],
        [cat.x + 17, y - 19],
        [cat.x + 18, y - 9],
      ]);
      context.fillRect(cat.x - 15, y - 16 + Math.sin(time * 4) * 2, 4, 15);
      disc(cat.x + 13, y - 8, 1.3, "#8dffb0");
    }
  };

  const draw = (delta: number, now: number) => {
    const time = now / 1000;
    const sky = context.createLinearGradient(0, 0, 0, height);
    sky.addColorStop(0, "#060814");
    sky.addColorStop(1, (weather?.cloudCover ?? 0) > 70 ? "#30284a" : "#1d1740");
    context.fillStyle = sky;
    context.fillRect(0, 0, width, height);
    const clear = 1 - (weather?.cloudCover ?? 0) / 100;
    for (const star of stars) {
      context.fillStyle = `rgba(255, 246, 224, ${clear * (0.25 + 0.25 * Math.sin(time + star.x * 40))})`;
      context.fillRect(star.x * width, star.y * height, 1.6, 1.6);
    }

    const m = moon();
    disc(m.x, m.y, 22, "#fff1c4");
    disc(m.x - 7, m.y - 5, 2.4, "#6b5c30");
    if (moonParty > 0) {
      context.fillStyle = "#6b5c30";
      context.fillRect(m.x + 4, m.y - 6, 8, 2);
      polygon("#ff6fae", [
        [m.x - 14, m.y - 18],
        [m.x + 2, m.y - 48],
        [m.x + 12, m.y - 20],
      ]);
    } else {
      disc(m.x + 8, m.y - 5, 2.4, "#6b5c30");
    }

    if (ufo.x > -60 && ufo.x < width + 60) {
      const y = height * 0.18 + Math.sin(time * 3) * 8;
      disc(ufo.x, y - 5, 8, "#8dffb0");
      context.fillStyle = "#9aa6c8";
      context.beginPath();
      context.ellipse(ufo.x, y, 24, 7, 0, 0, Math.PI * 2);
      context.fill();
    }

    for (const rocket of rockets) {
      disc(rocket.x, rocket.y, 2.4, "#fff6e0");
      disc(rocket.x + random(-2, 2), rocket.y + 9, 1.6, rocket.color);
    }
    for (const p of sparks) {
      context.globalAlpha = Math.max(0, 1 - p.age / p.life);
      disc(p.x, p.y, p.size, p.color);
    }
    context.globalAlpha = 1;

    drawTown(time);
    drawGround(time);

    if (newYearNext() || finale > 0) {
      const p = pole();
      context.fillStyle = "#69739c";
      context.fillRect(p.x - 2, p.top, 4, groundY() - p.top);
      // It rests at the top until the show, where the window-wide ball takes over.
      drawBall(context, p.x, finale > 0 ? groundY() - 120 : p.top, 20, time);
      context.fillStyle = "#f2cd74";
      context.font = "11px sans-serif";
      context.textAlign = "center";
      if (finale <= 0) context.fillText("test the drop", p.x, p.top - 30);
    }

    const drift = (weather?.wind ?? 0) * 2;
    // The theme always has flurries; real snowfall thickens them and rain replaces them.
    const raining = weather?.raining ?? false;
    const count = raining || weather?.snowing ? flakes.length : 90;
    context.strokeStyle = "rgba(150, 190, 255, 0.4)";
    context.lineWidth = 1;
    for (let i = 0; i < count; i++) {
      const flake = flakes[i]!;
      flake.y = (flake.y + (delta * flake.speed * (raining ? 520 : 45)) / height) % 1;
      flake.x =
        (flake.x + (delta * (drift + Math.sin(time + flake.speed * 20) * 12)) / width + 1) % 1;
      const x = flake.x * width;
      const y = flake.y * height;
      if (!raining) disc(x, y, flake.speed * 2.6, "rgba(240, 246, 255, 0.85)");
      else {
        context.beginPath();
        context.moveTo(x, y);
        context.lineTo(x - drift * 0.02, y - 12);
        context.stroke();
      }
    }

    context.textAlign = "center";
    context.font = "11px sans-serif";
    context.fillStyle = "#3a456e";
    const report = weather
      ? `${Math.round(weather.temperatureF)}°F outside${weather.snowing ? ", snowing" : weather.raining ? ", raining" : ""}`
      : "waiting for local weather";
    context.fillText(report, width / 2, groundY() + 17);
    const left = midnight - now;
    if (left < 3 * 3600_000) drawClock(left);
    if (bubble) {
      context.font = "600 12px sans-serif";
      const w = context.measureText(bubble.text).width + 16;
      context.fillStyle = "#fff6e0";
      context.beginPath();
      context.roundRect(bubble.x - w / 2, bubble.y - 14, w, 22, 8);
      context.fill();
      context.fillStyle = "#171104";
      context.fillText(bubble.text, bubble.x, bubble.y + 1);
    }
  };

  const drawOverlay = (now: number) => {
    top.clearRect(0, 0, view.innerWidth, view.innerHeight);
    top.lineCap = "round";
    for (let i = 1; i < trail.length; i++) {
      const point = trail[i]!;
      if (!point.joined) continue;
      const fade = Math.max(0, 1 - point.age / 5);
      top.strokeStyle = `rgba(255, 196, 80, ${fade * 0.35})`;
      top.lineWidth = 9;
      top.beginPath();
      top.moveTo(trail[i - 1]!.x, trail[i - 1]!.y);
      top.lineTo(point.x, point.y);
      top.stroke();
      top.strokeStyle = `rgba(255, 250, 225, ${fade})`;
      top.lineWidth = 2.5;
      top.stroke();
    }
    if (holding) {
      top.strokeStyle = "#aab3cf";
      top.lineWidth = 2;
      top.beginPath();
      top.moveTo(pointer.x, pointer.y);
      top.lineTo(pointer.x + 16, pointer.y + 44);
      top.stroke();
      top.strokeStyle = "#ffe9a8";
      top.lineWidth = 1.2;
      for (let i = 0; i < 14; i++) {
        const angle = random(0, Math.PI * 2);
        const reach = random(5, 18);
        top.beginPath();
        top.moveTo(pointer.x, pointer.y);
        top.lineTo(pointer.x + Math.cos(angle) * reach, pointer.y + Math.sin(angle) * reach);
        top.stroke();
      }
    }

    drawShow(now);
  };

  /** The last minute and the moment after it, over the whole window. */
  const drawShow = (now: number) => {
    const left = (rehearsal ?? midnight) - now;
    const duration = rehearsal === null ? DROP_MS : REHEARSAL_MS;
    const dropping = left > 0 && left <= duration && (rehearsal !== null || newYearNext());
    if (!dropping && finale <= 0) return;

    const time = now / 1000;
    const w = view.innerWidth;
    const h = view.innerHeight;
    const x = w / 2;
    const progress = dropping ? 1 - left / duration : 1;
    top.fillStyle = `rgba(4, 6, 18, ${dropping ? Math.min(0.72, progress * 6) : 0.4})`;
    top.fillRect(0, 0, w, h);

    const radius = Math.min(70, h / 11);
    const start = radius + 30;
    const end = h * 0.5;
    top.fillStyle = "#69739c";
    top.fillRect(x - 4, start - radius, 8, end - start + radius * 2);
    top.fillStyle = "#f2cd74";
    for (let tick = 0; tick <= 10; tick++) {
      top.fillRect(x - 14, start + ((end - start) * tick) / 10, 28, 2);
    }
    drawBall(top, x, start + (end - start) * progress, radius, time);

    // The year it is bringing in, dark until the ball lands.
    const year = String(new Date(midnight).getFullYear());
    top.textAlign = "center";
    top.font = `900 ${radius}px sans-serif`;
    top.fillStyle = dropping ? "#2c3359" : "#ffe7a8";
    top.shadowColor = "#e9bd55";
    top.shadowBlur = dropping ? 0 : 30;
    top.fillText(year, x, end + radius * 2.1);

    if (dropping) {
      const seconds = Math.ceil(left / 1000);
      // Each new second lands big and settles.
      const beat = (left / 1000) % 1;
      const last = seconds <= 10;
      const size = Math.min(110, h / 7) * (1 + 0.35 * Math.max(0, beat - 0.6) * 2.5);
      const y = h * 0.83;
      const ring = Math.min(85, h / 9);
      top.shadowBlur = 0;
      top.lineWidth = 9;
      top.strokeStyle = "rgba(255, 255, 255, 0.12)";
      top.beginPath();
      top.arc(x, y, ring, 0, Math.PI * 2);
      top.stroke();
      top.strokeStyle = last ? "#ff6fae" : "#f2cd74";
      top.beginPath();
      top.arc(x, y, ring, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * left) / duration);
      top.stroke();
      top.font = `900 ${size}px sans-serif`;
      top.fillStyle = last ? "#ffffff" : "#ffe7a8";
      top.shadowColor = last ? "#ff6fae" : "#e9bd55";
      top.shadowBlur = 28;
      top.textBaseline = "middle";
      top.fillText(String(seconds), x, y);
      top.textBaseline = "alphabetic";
    } else {
      top.font = `900 ${Math.min(72, w / 13)}px sans-serif`;
      top.fillStyle = "#ffe7a8";
      top.fillText(finaleTitle, x, h * 0.8);
      top.shadowBlur = 0;
      for (const piece of confetti) {
        top.fillStyle = piece.color;
        const py = ((piece.y + time * piece.speed) % 1) * h;
        const px = piece.x * w + Math.sin(time * 2 + piece.y * 20) * 18;
        top.save();
        top.translate(px, py);
        top.rotate(time * 4 + piece.x * 30);
        top.fillRect(-4, -2, 9, 5);
        top.restore();
      }
    }
    top.shadowBlur = 0;
  };

  const step = (delta: number, now: number) => {
    if (rehearsal !== null && now >= rehearsal) {
      rehearsal = null;
      finale = 6;
      finaleTitle = "HAPPY NEW YEAR!";
    }
    if (now >= midnight) {
      const date = new Date(midnight);
      finaleTitle =
        date.getMonth() === 0 && date.getDate() === 1
          ? `HAPPY NEW YEAR ${date.getFullYear()}!`
          : "Midnight!";
      // A window that slept through midnight gets no late show.
      finale = now - midnight < 60_000 ? 60 : 0;
      midnight = nextMidnight(now);
    }
    finale = Math.max(0, finale - delta);
    nextShot -= delta;
    if (nextShot <= 0) {
      launch(random(width * 0.08, width * 0.92), random(height * 0.08, height * 0.4));
      nextShot = finale > 0 ? random(0.08, 0.25) : random(1.5, 4.5);
    }
    for (let i = rockets.length - 1; i >= 0; i--) {
      const rocket = rockets[i]!;
      rocket.y -= 420 * delta;
      if (rocket.y <= rocket.targetY) {
        burst(rocket.x, rocket.y, rocket.color, finale > 0 ? 1.4 : 1);
        rockets.splice(i, 1);
      }
    }
    for (let i = sparks.length - 1; i >= 0; i--) {
      const p = sparks[i]!;
      p.age += delta;
      p.x += p.vx * delta;
      p.y += p.vy * delta;
      p.vx *= 1 - delta * 1.4;
      p.vy = p.vy * (1 - delta * 1.4) + 60 * delta;
      if (p.age > p.life) sparks.splice(i, 1);
    }
    if (fuse !== null) {
      const before = fuse;
      fuse -= delta;
      if (before > 0 && fuse <= 0) bottleRocket = { x: bottle().x, y: groundY() - 60 };
      if (fuse < -7) fuse = null;
    }
    if (bottleRocket) {
      bottleRocket.y -= 380 * delta;
      bottleRocket.x += 90 * delta + random(-3, 3);
      sparks.push({
        x: bottleRocket.x,
        y: bottleRocket.y,
        vx: random(-20, 20),
        vy: random(20, 90),
        age: 0,
        life: 0.5,
        color: "#ffd98a",
        size: 2,
      });
      if (bottleRocket.y < height * 0.16) {
        burst(bottleRocket.x, bottleRocket.y, pick(COLORS), 1.8);
        say(bottleRocket.x, bottleRocket.y + 70, "BANG!");
        bottleRocket = null;
      }
    }
    for (let i = trail.length - 1; i >= 0; i--) {
      trail[i]!.age += delta;
      if (trail[i]!.age > 5) trail.splice(i, 1);
    }
    for (const house of houses) house.waving = Math.max(0, house.waving - delta);
    if (bubble && (bubble.left -= delta) <= 0) bubble = null;
    moonParty = Math.max(0, moonParty - delta);
    snowmanHat = Math.max(0, snowmanHat - delta);
    cat.jumping = Math.max(0, cat.jumping - delta);
    cat.x = cat.x > width + 400 ? -60 : cat.x + 14 * delta;
    if (ufo.x >= -60 && ufo.x <= width + 60) ufo.x += 90 * delta;
    else if ((ufo.wait -= delta) <= 0) ufo = { x: -50, wait: random(60, 150) };
  };

  let frame = 0;
  let last = view.performance.now();
  const loop = (at: number) => {
    frame = view.requestAnimationFrame(loop);
    // Thirty frames a second is plenty for a backdrop.
    if (at - last < 32) return;
    const delta = still ? 0 : Math.min(0.1, (at - last) / 1000);
    last = at;
    fit();
    if (width === 0 || height === 0) return;
    const now = Date.now();
    step(delta, now);
    draw(delta, now);
    drawOverlay(now);
  };
  frame = view.requestAnimationFrame(loop);

  return {
    setWeather: (next) => (weather = next),
    stop: () => {
      view.cancelAnimationFrame(frame);
      view.removeEventListener("touchmove", onTouchMove);
      view.removeEventListener("pointerdown", onDown);
      view.document.body.style.cursor = "";
      view.removeEventListener("pointermove", onMove);
      view.removeEventListener("keydown", onKey);
    },
  };
}
