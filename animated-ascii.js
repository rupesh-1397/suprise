/*
 * Animated ASCII Portrait
 * ---------------------
 * Turns a photo into ASCII characters on a <canvas> and brings it to life in a
 * cinematic full-window scene: a camera pull-back reveal, breathing, swaying hair,
 * blinking eyes that follow your cursor, a drifting ASCII backdrop with a beam
 * of light, film grain, a soft spotlight under the cursor, and click ripples.
 *
 * Plain JavaScript, no libraries, no build step. MIT licensed.
 */
(() => {
  "use strict";

  // ---------- Settings you can tweak ----------
  // Light → dense. Plain keyboard characters, sorted by how much "ink" they use.
  const RAMP = "  .`'-,_:;!|/\\()[]{}<>?+*itfjlrcvxnuzXYUJCLQ0OZmwqpdbkhao#MW&8%B@$";   // a space means "leave this spot black"
  const BG_RAMP = " .,:;~-";           // characters for the drifting backdrop
  const SCRAMBLE = "01 23456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz !@#$%&*+-=<>?/\\[]{}";
  const FONT = "'Courier New', ui-monospace, Menlo, monospace";
  const CHAR_ASPECT = 0.6;             // monospace glyph width ÷ height
  const CHAR_SIZE = 5.6;               // balanced character density for smooth real-time rendering
  const REVEAL_SECONDS = 4.2;
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  const canvas = document.getElementById("portrait");
  const ctx = canvas.getContext("2d");

  let settings = window.PORTRAIT_SETTINGS || {};
  let theme = localStorage.getItem("ascii-theme") || "dark"; // "dark" | "paper"
  let image = null;
  let cells = [];        // every visible character of the portrait
  let grid = [];         // grid[row][col] -> cell or null
  let eyes = [];
  let cols = 0, rows = 0, cellW = 0, cellH = 0, offsetX = 0, offsetY = 0;
  let stage = { x: 0, y: 0, w: 0, h: 0 };   // the scene area (the whole window)
  let bg = { cols: 0, rows: 0, w: 0, h: 0, skip: null };
  let mouseRadius = 180;
  let grain = null;
  let floodParticles = [];
  let floodEndTime = 0;
  let startTime = performance.now();
  let debug = false;
  let lastRenderAt = 0;
  const FRAME_INTERVAL = 1000 / 30;

  // Mouse: raw position, a smoothed position that glides after it, and a 0..1
  // "presence" that fades in and out so the effect never pops.
  const mouse = { x: 0, y: 0, sx: 0, sy: 0, active: false, presence: 0 };
  const gaze = { x: 0, y: 0 };
  const ripples = [];
  const dust = Array.from({ length: 90 }, () => ({
    x: Math.random(), y: Math.random(), s: 0.2 + Math.random() * 0.8, p: Math.random() * 6.28,
  }));

  // ---------- Helpers ----------
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const easeOut = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
  const hash = (a, b, c = 0) => {
    const s = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
    return s - Math.floor(s);
  };

  // Is point (x, y) inside the polygon [[x, y], ...]?
  const pointInPoly = (x, y, poly) => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };

  // ---------- Layout: the portrait framed inside the window ----------
  function build() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const W = window.innerWidth, H = window.innerHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    canvas.style.width = W + "px"; canvas.style.height = H + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    stage = { x: 0, y: 0, w: W, h: H };
    floodParticles = [];
    if (!image) return;

    // The scene fills the whole window: no bars or frame, the backdrop runs edge to edge.
    stage = { x: 0, y: 0, w: W, h: H };

    // Portrait fills the frame height and runs off the bottom edge, like a film close-up.
    const imgAspect = image.width / image.height;
    const portraitH = W >= H ? stage.h * (imgAspect > 1 ? 1.0 : 1.1) : Math.min(stage.h * 0.9, (stage.w * 0.96) / imgAspect);
    rows = clamp(Math.round(portraitH / CHAR_SIZE), 90, 190); // bounded grid keeps per-frame text rendering responsive
    cols = Math.round((rows * imgAspect) / CHAR_ASPECT);
    cellH = portraitH / rows; cellW = cellH * CHAR_ASPECT;
    offsetX = stage.x + (stage.w - cols * cellW) / 2;
    offsetY = W >= H ? stage.y + stage.h * 0.005 : stage.y + (stage.h - rows * cellH) / 2;
    mouseRadius = Math.max(100, stage.h * 0.16);

    // Shrink the photo to one pixel per character and read the pixels.
    const off = document.createElement("canvas");
    off.width = cols; off.height = rows;
    const octx = off.getContext("2d", { willReadFrequently: true });
    octx.imageSmoothingQuality = "high";
    octx.drawImage(image, 0, 0, cols, rows);
    const px = octx.getImageData(0, 0, cols, rows).data;
    const lumAt = (c, r) => {
      const j = (clamp(r, 0, rows - 1) * cols + clamp(c, 0, cols - 1)) * 4;
      return (0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) / 255;
    };
    const localMean = (c, r) => {
      let sum = 0, n = 0;
      for (let y = r - 2; y <= r + 2; y++) for (let x = c - 4; x <= c + 4; x++) { sum += lumAt(x, y); n++; }
      return sum / n;
    };

    // Background = transparent pixels, plus near-white pixels connected to the
    // photo's border (flood fill), so plain white backdrops disappear too.
    const isBackdrop = (c, r) => {
      const j = (r * cols + c) * 4;
      if (px[j + 3] < 200) return true;
      const sat = Math.max(px[j], px[j + 1], px[j + 2]) - Math.min(px[j], px[j + 1], px[j + 2]);
      return lumAt(c, r) > 0.8 && sat < 30;
    };
    const bgMask = new Uint8Array(cols * rows);
    const stack = [];
    for (let c = 0; c < cols; c++) stack.push(c, 0, c, rows - 1);
    for (let r = 0; r < rows; r++) stack.push(0, r, cols - 1, r);
    while (stack.length) {
      const r = stack.pop(), c = stack.pop();
      if (c < 0 || r < 0 || c >= cols || r >= rows || bgMask[r * cols + c] || !isBackdrop(c, r)) continue;
      bgMask[r * cols + c] = 1;
      stack.push(c + 1, r, c - 1, r, c, r + 1, c, r - 1);
    }
    const bgAt = (c, r) => c < 0 || r < 0 || c >= cols || r >= rows ? r < rows : bgMask[r * cols + c];

    const hand = settings.hand && settings.hand.length > 2 ? settings.hand : null;
    const fingers = (settings.fingers || []).map((line) => line.map(([x, y]) => [x * cols, y * rows]));
    // Distance from cell (c, r) to a finger line, plus position along it (0..1).
    const distToLine = (c, r, pts) => {
      let best = 1e9, bestU = 0, total = 0, run = 0;
      for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
        const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy, len = Math.sqrt(len2);
        const k = clamp(((c - ax) * dx + (r - ay) * dy) / len2, 0, 1);
        const d = Math.hypot((ax + dx * k - c) * CHAR_ASPECT, ay + dy * k - r);
        if (d < best) { best = d; bestU = (run + k * len) / total; }
        run += len;
      }
      return [best, bestU];
    };

    const face = settings.face || { x: 0.5, y: 0.35, w: 0.22, h: 0.28 };
    const fcx = face.x * cols, fcy = face.y * rows;
    cells = []; grid = Array.from({ length: rows }, () => new Array(cols).fill(null));

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = (r * cols + c) * 4;
        // Skip the background, and trim one cell off its edge to remove halos.
        if (bgAt(c, r) || bgAt(c - 1, r) || bgAt(c + 1, r) || bgAt(c, r - 1) || bgAt(c, r + 1)) continue;
        const R = px[i], G = px[i + 1], B = px[i + 2];
        // Brightness, with local contrast boosted so hair strands and features pop.
        const base = lumAt(c, r);
        const detail = base - localMean(c, r);
        const inHand = hand && pointInPoly(c / cols, r / rows, hand);
        const lum = clamp(base + detail * 1.6, 0, 1);

        const cell = { c, r, R, G, B, lum };
        // Face oval distance (1 = on the edge). Hair = darker cells outside the face.
        const fd = Math.hypot((c - fcx) / (face.w * cols), (r - fcy) / (face.h * rows));
        const onBody = (settings.body || []).some((poly) => pointInPoly(c / cols, r / rows, poly));
        cell.hair = fd > 1 && lum < 0.33 && !onBody ? clamp((fd - 1) * 1.4, 0, 1) * smooth(fcy - face.h * rows, rows * 0.7, r) : 0;
        cell.body = r / rows;   // 0 at the top → 1 at the bottom (used for breathing)
        // During the opening, this cell is hidden until its own incoming
        // tide particle reaches this exact grid coordinate.
        cell.delay = 0;
        cell.floodArrival = 0;
        cell.seed = hash(r, c, 7);
        if (inHand && fingers.length) {
          // Find the nearest finger line (distance in character heights) and how far along it we are.
          let d1 = 1e9, d2 = 1e9, best = -1, along = 0;
          fingers.forEach((line, fi) => {
            const [d, u] = distToLine(c, r, line);
            if (d < d1) { d2 = d1; d1 = d; best = fi; along = u; } else if (d < d2) d2 = d;
          });
          if (d1 < 2.2) {
            cell.finger = best;                 // which finger (0 = index)
            cell.along = along;                 // 0 at the knuckle → 1 at the tip
            cell.crease = d2 - d1 < 0.6;        // halfway between two fingers = the gap
            cell.core = d1 < 0.7;               // the middle of the finger
          }
        }
        if (cell.hair) {
          // Split hair into thin strands that follow the hair's gentle curve.
          // Every strand gets its own speed, swing and timing so they move independently.
          const strand = Math.floor((c + Math.sin(r * 0.08) * 2.5) / 1.5);
          cell.sPhase = hash(strand, 1) * 6.283;
          cell.sSpeed = 0.6 + hash(strand, 2) * 0.8;
          // Only some strands catch the wind: about 1 in 4, plus loose strands at the outer
          // edge on the windward side. The rest stay almost still, like real hair.
          // (worked out below, once we know which cells are at the edge)
          cell.strand = strand;
          cell.windSide = smooth(face.x - 0.05, face.x + 0.3, c / cols);   // 0 = sheltered side
        }
        cells.push(cell);
        grid[r][c] = cell;
      }
    }

    // Backdrop grid: bigger, faint characters. Skip spots hidden behind the portrait.
    bg.h = cellH * 2; bg.w = bg.h * CHAR_ASPECT;
    bg.cols = Math.ceil(stage.w / bg.w); bg.rows = Math.ceil(stage.h / bg.h);
    bg.skip = new Uint8Array(bg.cols * bg.rows);
    for (let r = 0; r < bg.rows; r++) for (let c = 0; c < bg.cols; c++) {
      const gc = Math.floor((stage.x + (c + 0.5) * bg.w - offsetX) / cellW);
      const gr = Math.floor((stage.y + (r + 0.5) * bg.h - offsetY) / cellH);
      if (grid[gr] && grid[gr][gc]) bg.skip[r * bg.cols + c] = 1;
    }

    // Stretch the tones so the darkest 3% and brightest 3% use the full ramp.
    const sorted = cells.map((k) => k.lum).sort((a, b) => a - b);
    const lo = sorted[Math.floor(sorted.length * 0.03)] || 0, hi = sorted[Math.floor(sorted.length * 0.97)] || 1;
    for (const k of cells) if (!k.hand) k.lum = clamp((k.lum - lo) / (hi - lo || 1), 0, 1);

    // Feather: how many cells each character is from the background (or the photo's edge).
    // Characters near the edge fade out, so the portrait melts into the backdrop.
    const FEATHER = Math.round(60 / cellH);   // ~60px soft edge, whatever the character size
    const dist = new Float32Array(cols * rows).fill(FEATHER);
    const queue = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (bgMask[i]) { dist[i] = 0; queue.push(i); }
      else {
        const edge = Math.min(c + 1, cols - c, r + 1, rows - r);   // distance to the photo's border
        if (edge < FEATHER) { dist[i] = edge; queue.push(i); }
      }
    }
    for (let q = 0; q < queue.length; q++) {
      const i = queue[q], c = i % cols, r = (i / cols) | 0, d = dist[i] + 1;
      if (d >= FEATHER) continue;
      for (const j of [c > 0 ? i - 1 : -1, c < cols - 1 ? i + 1 : -1, r > 0 ? i - cols : -1, r < rows - 1 ? i + cols : -1]) {
        if (j >= 0 && dist[j] > d) { dist[j] = d; queue.push(j); }
      }
    }
    for (const k of cells) {
      const f = smooth(0, FEATHER, dist[k.r * cols + k.c]);
      k.fade = f;
      if (k.hair) {
        const loose = f < 0.9;
        const active = hash(k.strand, 4) > 0.75 || (loose && hash(k.strand, 5) > 0.4);
        k.sAmp = active ? (0.6 + hash(k.strand, 3) * 0.9) * (0.3 + 0.7 * k.windSide) : 0.08;
      }
    }

    addFlyaways();
    applyTheme();
    buildEyes();
    buildFloodParticles();
  }

  // Flyaway hairs: thin strands that reach out over the photo's white background.
  // They are only a pixel or two wide, so we look at the photo in finer detail (4×4 samples
  // per character), measure how much of each background spot is covered by dark hair, and
  // work out which way the strand runs so it can be drawn as - / | \ .
  function addFlyaways() {
    const SUB = 4, w = cols * SUB, h = rows * SUB;
    const hi = document.createElement("canvas");
    hi.width = w; hi.height = h;
    const hctx = hi.getContext("2d", { willReadFrequently: true });
    hctx.drawImage(image, 0, 0, w, h);
    const d = hctx.getImageData(0, 0, w, h).data;
    const dark = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const j = i * 4;
      if (d[j + 3] < 128) continue;
      if ((0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]) / 255 < 0.8) dark[i] = 1;
    }
    const face = settings.face || { x: 0.5 };
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (grid[r][c]) continue;   // already a normal character
        // Skip spots touching the hair's solid edge, otherwise the edge itself would be traced
        // as an outline. Real flyaways reach further out than that.
        let touching = false;
        for (let y = r - 1; y <= r + 1 && !touching; y++) for (let x = c - 1; x <= c + 1; x++) if (grid[y]?.[x]) { touching = true; break; }
        if (touching) continue;
        // How much of this spot is hair, and the average hair colour.
        let n = 0, R = 0, G = 0, B = 0;
        for (let y = r * SUB; y < (r + 1) * SUB; y++) for (let x = c * SUB; x < (c + 1) * SUB; x++) {
          const i = y * w + x;
          if (dark[i]) { n++; R += d[i * 4]; G += d[i * 4 + 1]; B += d[i * 4 + 2]; }
        }
        const cover = n / (SUB * SUB);
        if (cover < 0.06 || cover > 0.55) continue;   // thin strands only, not solid hair
        // Direction of the strand: spread of dark samples in a 3×3-character window.
        let m = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
        for (let y = (r - 1) * SUB; y < (r + 2) * SUB; y++) for (let x = (c - 1) * SUB; x < (c + 2) * SUB; x++) {
          if (x < 0 || y < 0 || x >= w || y >= h || !dark[y * w + x]) continue;
          const X = x * CHAR_ASPECT, Y = y;   // undo the narrow character shape
          m++; sx += X; sy += Y; sxx += X * X; syy += Y * Y; sxy += X * Y;
        }
        const mx = sx / m, my = sy / m;
        const cxx = sxx / m - mx * mx, cyy = syy / m - my * my, cxy = sxy / m - mx * my;
        const angle = 0.5 * Math.atan2(2 * cxy, cxx - cyy);           // strand direction
        const spread = Math.sqrt((cxx - cyy) ** 2 + 4 * cxy * cxy) / (cxx + cyy + 1e-6);
        let ch = "~";
        if (spread > 0.35) {
          const a = ((angle % Math.PI) + Math.PI) % Math.PI;          // 0..π, y points down
          ch = a < Math.PI / 8 || a > (7 * Math.PI) / 8 ? "-" : a < (3 * Math.PI) / 8 ? "\\" : a < (5 * Math.PI) / 8 ? "|" : "/";
        }
        const strand = Math.floor((c + Math.sin(r * 0.08) * 2.5) / 1.5);
        cells.push({
          c, r, R: R / n, G: G / n, B: B / n, lum: 0.3, wisp: ch,
          fade: clamp(cover * 2.2, 0.25, 0.85),          // thin strands are faint
          hair: 1, strand, body: r / rows,
          sPhase: hash(strand, 1) * 6.283, sSpeed: 0.6 + hash(strand, 2) * 0.8,
          // Flyaways always catch the wind, more on the windward side.
          sAmp: (0.7 + hash(strand, 3) * 0.8) * (0.4 + 0.6 * smooth(face.x - 0.05, face.x + 0.3, c / cols)),
          delay: 3.45 + hash(c, r) * 0.25, seed: hash(r, c, 7),
        });
      }
    }
  }

  // Character + colour for every cell depend on the theme.
  function applyTheme() {
    document.body.dataset.theme = theme;
    for (const cell of cells) {
      const { lum, R, G, B } = cell;
      // High contrast: shadows thin out, skin and highlights become bright solid glyphs.
      const n = clamp(((theme === "dark" ? lum : 1 - lum) - 0.04) / 0.92, 0, 1);
      // Dark hair still gets light strokes; edge characters get lighter so the outline dissolves.
      const ink = (0.2 + 0.8 * Math.pow(n, 0.85)) * (0.45 + 0.55 * cell.fade);
      cell.ink = ink;
      cell.ch = cell.wisp || RAMP[clamp(Math.round(ink * (RAMP.length - 1)), 0, RAMP.length - 1)];

      // Colour: the photo's own colour, a little more saturated, at the brightness of the tone.
      const grey = (R + G + B) / 3, sat = 1.35;
      let r = grey + (R - grey) * sat, g = grey + (G - grey) * sat, b = grey + (B - grey) * sat;
      const m = Math.max(r, g, b, 1);
      const value = theme === "dark" ? 120 + ink * 135 : 110 - ink * 100;
      r = clamp((r / m) * value, 0, 255) | 0; g = clamp((g / m) * value, 0, 255) | 0; b = clamp((b / m) * value, 0, 255) | 0;
      cell.color = `rgb(${r},${g},${b})`;
    }
    // Film grain texture, made once.
    grain = document.createElement("canvas");
    grain.width = grain.height = 160;
    const g = grain.getContext("2d");
    const img = g.createImageData(160, 160);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() * 255;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    grain = ctx.createPattern(grain, "repeat");
  }

  // Collect the cells inside each eye so we can blink and move the pupils.
  function buildEyes() {
    eyes = (settings.eyes || []).map((e) => {
      const cx = e.x * cols, cy = e.y * rows, rx = (e.w * cols) / 2, ry = Math.max((e.h * rows) / 2, 1.5);
      const list = [];
      for (let r = Math.floor(cy - ry); r <= Math.ceil(cy + ry); r++) {
        for (let c = Math.floor(cx - rx); c <= Math.ceil(cx + rx); c++) {
          const cell = grid[r] && grid[r][c];
          if (!cell) continue;
          const u = (c - cx) / rx, v = (r - cy) / ry;
          if (u * u + v * v <= 1) { cell.eye = { u, v, cy }; list.push(cell); }
        }
      }
      // Sample a real, non-space skin character just above the eye. The old
      // single-cell lookup could select a blank ramp cell, making the whole
      // eye flash empty for a frame during a blink.
      let lid = null, best = Infinity;
      const searchR = Math.max(4, Math.ceil(ry * 2));
      for (let rr = Math.floor(cy - ry - 1); rr >= Math.floor(cy - ry - searchR); rr--) {
        for (let cc = Math.max(0, Math.floor(cx - rx)); cc <= Math.min(cols - 1, Math.ceil(cx + rx)); cc++) {
          const candidate = grid[rr]?.[cc];
          if (!candidate || !candidate.ch || candidate.ch === " ") continue;
          const score = Math.abs(cc - cx) + Math.abs(rr - (cy - ry - 1)) * 1.8;
          if (score < best) { best = score; lid = candidate; }
        }
        if (lid) break;
      }
      // A visible fallback is safer than a blank eyelid if the crop is unusual.
      const lidGlyph = lid?.ch && lid.ch !== " " ? lid.ch : "_";
      const lidColor = lid?.color || (theme === "dark" ? "#b99b83" : "#8e7568");
      for (const cell of list) cell.eye.lid = { ch: lidGlyph, color: lidColor };
      return { cells: list, cx, cy, rx, ry, lidColor };
    });
  }

  // Natural blink: quick close, tiny closed hold, slightly slower reopen.
  // The caller gates this behind full portrait completion.
  function blinkAmount(t) {
    if (t < 0) return 0;
    const period = 5.35;
    const n = Math.floor(t / period);
    const local = t - n * period;
    const onset = 0.48 + hash(n, 3) * 1.35;
    const pulse = (age) => {
      if (age < 0 || age > 0.31) return 0;
      if (age < 0.085) return easeOut(age / 0.085);
      if (age < 0.13) return 1;
      return 1 - smooth(0.13, 0.31, age);
    };
    const first = pulse(local - onset);
    const second = hash(n, 9) > 0.72 ? pulse(local - onset - 0.39) * 0.92 : 0;
    return Math.max(first, second);
  }

  // ---------- Draw one frame ----------
  function frame(now) {
    requestAnimationFrame(frame);
    if (now - lastRenderAt < FRAME_INTERVAL) return;
    lastRenderAt = now;
    const W = window.innerWidth, H = window.innerHeight;
    const t = (now - startTime) / 1000;
    if (openingMessage && openingChars.length && document.body.classList.contains("opening-sequence") && floodTimeline) {
      // Each letter is pushed away only when the curved tsunami crest reaches it.
      // The same front function controls the visible particle wave below.
      const msgRect = openingMessage.getBoundingClientRect();
      const msgY = msgRect.top + msgRect.height * 0.52;
      const front = tsunamiFrontAt(msgY, t, W, H);
      const band = W * 0.105;
      for (let i = 0; i < openingChars.length; i++) {
        const span = openingChars[i];
        const charX = msgRect.left + span.offsetLeft + span.offsetWidth * 0.5;
        const passed = smooth(front - band, front + band, charX);
        const scatter = hash(i, 77);
        const pushX = passed * (16 + scatter * 34);
        const pushY = passed * (scatter - 0.5) * 27;
        const rotate = passed * (scatter - 0.5) * 24;
        const opacity = 1 - smooth(0.12, 0.96, passed);
        span.style.opacity = String(opacity);
        span.style.transform = `translate3d(${-pushX}px, ${pushY}px, 0) rotate(${rotate}deg) scale(${1 - passed * 0.18})`;
        span.style.filter = `blur(${passed * 2.2}px)`;
      }
    }
    const dedication = document.getElementById("dedication");
    if (dedication && document.body.classList.contains("opening-sequence") && floodEndTime > 0) {
      const shown = smooth(floodEndTime + 0.18, floodEndTime + 1.15, t);
      dedication.style.opacity = String(shown);
      dedication.style.transform = `translate(-50%, ${-10 + 10 * shown}px)`;
    }
    const motion = calib && !calib.done ? 0 : reduceMotion ? 0.2 : 1;   // hold still during set-up
    const dark = theme === "dark";
    const S = stage;

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.beginPath(); ctx.rect(S.x, S.y, S.w, S.h); ctx.clip();
    ctx.fillStyle = dark ? "#070b14" : "#f3efe7";
    ctx.fillRect(S.x, S.y, S.w, S.h);
    if (!cells.length) { ctx.restore(); return; }

    // Smooth mouse: glide toward the pointer, fade in/out.
    mouse.sx += (mouse.x - mouse.sx) * 0.14;
    mouse.sy += (mouse.y - mouse.sy) * 0.14;
    mouse.presence += ((mouse.active ? 1 : 0) - mouse.presence) * 0.06;

    drawBackdrop(t, motion, dark);

    // Render the opening character flood over the clean backdrop and beneath
    // the portrait layer. Without this call the sentence is swept away, but
    // the particles themselves are never drawn.
    drawCodeFlood(t, W, H);

    // Camera: starts close on the eyes and pulls back during the reveal,
    // then keeps a slow drift and gentle push-in.
    const face = settings.face || { x: 0.5, y: 0.35 };
    const eyeY = eyes.length ? eyes[0].cy / rows : face.y;
    const intro = easeOut(Math.max(0, t - 2.4) / 1.8);
    const fx = offsetX + face.x * cols * cellW;
    const fy = offsetY + (eyeY + (face.y - eyeY) * intro) * rows * cellH;
    // Keep the portrait grid at its final scale while the tide assembles it.
    // Only a restrained, late camera drift remains after the formation.
    const zoom = 1 + motion * 0.025 * smooth(5.2, 8.0, t) * (0.5 - 0.5 * Math.cos(t * 0.14));
    const driftX = Math.sin(t * 0.21) * 8 * motion, driftY = Math.cos(t * 0.17) * 5 * motion;
    const breathe = Math.sin(t * 1.25) * motion;  // ~12 breaths a minute
    ctx.save();
    ctx.translate(fx + driftX, fy + driftY);
    ctx.scale(zoom, zoom);
    ctx.translate(-fx, -fy);

    // Screen → portrait space (so the cursor lines up even while zoomed).
    const toWorld = (sx, sy) => [(sx - fx - driftX) / zoom + fx, (sy - fy - driftY) / zoom + fy];
    const [mx, my] = toWorld(mouse.sx, mouse.sy);
    const R = mouseRadius / zoom, pres = mouse.presence;

    // Soft spotlight under the cursor.
    if (pres > 0.01) {
      const spot = ctx.createRadialGradient(mx, my, 0, mx, my, R * 1.3);
      spot.addColorStop(0, dark ? `rgba(255,255,255,${0.12 * pres})` : `rgba(255,255,255,${0.5 * pres})`);
      spot.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = spot;
      ctx.fillRect(mx - R * 1.3, my - R * 1.3, R * 2.6, R * 2.6);
    }

    // Eyes follow the cursor (or wander when idle).
    const eyeMidX = offsetX + (eyes.length ? eyes.reduce((s, e) => s + e.cx, 0) / eyes.length : 0) * cellW;
    const eyeMidY = offsetY + (eyes.length ? eyes[0].cy : 0) * cellH;
    const wanderX = Math.sin(t * 0.4) * 0.4, wanderY = Math.sin(t * 0.3) * 0.2;
    const targetX = wanderX + (clamp((mx - eyeMidX) / 300, -1, 1) - wanderX) * pres;
    const targetY = wanderY + (clamp((my - eyeMidY) / 300, -1, 1) - wanderY) * pres;
    gaze.x += (targetX - gaze.x) * 0.08; gaze.y += (targetY - gaze.y) * 0.08;
    const openingTideActive = document.body.classList.contains("opening-sequence") && floodParticles.length > 0;
    const portraitComplete = !openingTideActive || t >= floodEndTime;
    const blink = portraitComplete ? blinkAmount(openingTideActive ? t - floodEndTime : t) : 0;
    const wind = settings.wind || { x: 1, y: 0 };
    const chestX = offsetX + cols * cellW * 0.5;

    for (let i = ripples.length - 1; i >= 0; i--) if (t - ripples[i].t > 2.5) ripples.splice(i, 1);
    const rippleWorld = ripples.map((rp) => { const [x, y] = toWorld(rp.x, rp.y); return { x, y, age: t - rp.t }; });

    ctx.font = `bold ${cellH * 1.1}px ${FONT}`;
    ctx.textBaseline = "top";
    let lastStyle = "";
    const glowing = [];   // characters to re-draw with a light overlay
    // The tide owns the reveal: no pale/white portrait is drawn underneath it.
    // Each cell becomes visible only on the frame its matching particle settles.
    const openingTide = document.body.classList.contains("opening-sequence") && floodParticles.length > 0;

    for (const cell of cells) {
      const p = openingTide ? (t >= cell.floodArrival ? 1 : 0) : (t - cell.delay) / 0.7;
      if (p <= 0) continue;
      let ch = cell.ch, color = cell.color, alpha = cell.fade;
      if (!openingTide && p < 1) {
        alpha *= p;
        ch = SCRAMBLE[(Math.floor(t * 30 + cell.seed * 100)) % SCRAMBLE.length];
      }

      let x = offsetX + cell.c * cellW;
      let y = offsetY + cell.r * cellH;
      let glow = 0;

      // Shoulders rise and fall a little with each breath.
      // Breathing moves the whole lower body: the chest rises, widens slightly and settles,
      // and the shoulders sway a touch from side to side.
      const lower = smooth(0.45, 1, cell.body);
      y -= breathe * 3.2 * lower;
      x += (x - chestX) * 0.006 * breathe * lower + Math.sin(t * 0.55) * 1.6 * lower * motion;

      // Hair sways like it is caught in a soft breeze.
      // Hair: gusts push the strands that catch the wind in the wind's direction,
      // then they settle back. The push grows toward the tips.
      if (cell.hair) {
        const w = cell.hair * motion * cell.sAmp;
        const sp = cell.sSpeed, ph = cell.sPhase;
        const gust = Math.pow(0.5 + 0.5 * Math.sin(t * sp + ph - cell.r * 0.09), 2);   // 0..1
        const flutter = Math.sin(t * sp * 3.1 + cell.r * 0.35 + ph * 2) * 0.25;
        x += (wind.x * gust * 2.4 + flutter) * w * cellW;
        y += (wind.y * gust * 2.4) * w * cellH * 0.6;
      }

      // Fingers: a dark gap between them, a brighter core, and a glint that runs
      // from knuckle to fingertip, one finger after another.
      if (cell.finger !== undefined && p >= 1) {
        if (cell.crease) { ch = ":"; alpha *= 0.5; }
        else {
          if (cell.core) ch = "@";
          const wave = (t * 0.7 - cell.finger * 0.18) % 2.5;         // each finger a little later
          const glint = 1 - Math.abs(wave * 1.6 - cell.along) * 4;      // bright spot sliding along
          glow = Math.max(glow, cell.core ? 0.25 : 0.1, glint > 0 ? glint * 0.9 : 0);
        }
      }

      // Eye tracking moves the original eye glyphs; during a blink each eye
      // cell converts to its sampled skin-tone lid glyph as the eyelid passes
      // it, top-down — the eye closes like a real lid in ASCII texture, with
      // no vertical squash, no blank patches and no painted overlay.
      if (cell.eye && p >= 1) {
        if (blink > 0.02 && blink > cell.eye.v + 0.12) {
          ch = cell.eye.lid ? cell.eye.lid.ch : "_";
          color = cell.eye.lid ? cell.eye.lid.color : color;
        } else {
          const src = grid[cell.r - Math.round(gaze.y)]?.[cell.c - Math.round(gaze.x * 2)];
          if (src && src.eye && Math.abs(cell.eye.u) < 0.85 && src.ch !== " ") {
            ch = src.ch; color = src.color;
          }
        }
      }

      // Cursor: soft water-like ripples that keep rolling outward from the pointer.
      if (pres > 0.01) {
        const dx = x - mx, dy = y - my, d2 = dx * dx + dy * dy;
        if (d2 < R * R) {
          const d = Math.sqrt(d2) || 1;
          const f = Math.pow(1 - d2 / (R * R), 2) * pres;        // fades out toward the edge
          const wave = Math.sin(d * 0.09 - t * 6);               // rings moving outward
          const push = wave * f * 4.5 * motion;                  // small, subtle movement
          x += (dx / d) * push; y += (dy / d) * push;
          glow = Math.max(0, wave) * f * 0.6;                   // crests catch the light
        }
      }

      // Click ripples: an expanding ring that lifts and lights the characters.
      for (const rp of rippleWorld) {
        const radius = rp.age * 420;
        const rdx = x - rp.x, rdy = y - rp.y, rd = Math.hypot(rdx, rdy);
        const band = 1 - Math.abs(rd - radius) / 50;
        if (band > 0) {
          const k = band * band * (1 - rp.age / 2.5);
          x += (rdx / (rd || 1)) * k * 10; y += (rdy / (rd || 1)) * k * 10;
          glow = Math.max(glow, k);
        }
      }

      // Shimmer: a few random characters twinkle each moment.
      if (p >= 1 && hash(cell.c, cell.r, Math.floor(t * 4)) > 0.996) glow = Math.max(glow, 0.6);

      if (ch === " ") continue;
      if (color + alpha !== lastStyle) {
        ctx.fillStyle = color; ctx.globalAlpha = alpha; lastStyle = color + alpha;
      }
      ctx.fillText(ch, x, y);
      if (glow > 0.03) glowing.push(ch, x, y, glow * cell.fade);
    }

    // The blink is drawn by transforming the eye's own ASCII cells above.
    // A thin lid crease deepens at closure for definition; no filled overlay
    // is painted, so the eyes never appear to vanish between blinks.
    if (blink > 0.015 && eyes.length) {
      for (const eye of eyes) {
        const left = offsetX + (eye.cx - eye.rx) * cellW;
        const right = offsetX + (eye.cx + eye.rx) * cellW;
        const top = offsetY + (eye.cy - eye.ry) * cellH;
        const mid = offsetY + eye.cy * cellH;
        const lidY = top + (mid - top) * blink;
        ctx.globalAlpha = Math.min(0.85, 0.25 + blink * 0.6);
        ctx.strokeStyle = eye.lidColor || (dark ? "#c5a58d" : "#8e7568");
        ctx.lineWidth = Math.max(1, cellH * 0.28);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(left, lidY);
        ctx.quadraticCurveTo((left + right) / 2, lidY + cellH * 0.2, right, lidY);
        ctx.stroke();
        if (blink > 0.72) {
          ctx.globalAlpha = (blink - 0.72) * 1.6;
          ctx.strokeStyle = dark ? "#594944" : "#9b7770";
          ctx.lineWidth = Math.max(0.8, cellH * 0.14);
          ctx.beginPath();
          ctx.moveTo(left + cellW, mid);
          ctx.quadraticCurveTo((left + right) / 2, mid + cellH * 0.15, right - cellW, mid);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    }

    if (debug) {   // press D to check eye/face positions against the photo
      ctx.globalAlpha = 0.4;
      ctx.drawImage(image, offsetX, offsetY, cols * cellW, rows * cellH);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = "lime"; ctx.lineWidth = 1;
      const f = settings.face || {};
      ctx.beginPath();
      ctx.ellipse(offsetX + f.x * cols * cellW, offsetY + f.y * rows * cellH, f.w * cols * cellW, f.h * rows * cellH, 0, 0, 6.29);
      for (const e of eyes) { ctx.moveTo(offsetX + (e.cx + e.rx) * cellW, offsetY + e.cy * cellH); ctx.ellipse(offsetX + e.cx * cellW, offsetY + e.cy * cellH, e.rx * cellW, e.ry * cellH, 0, 0, 6.29); }
      for (const poly of settings.body || []) {
        poly.forEach(([hx, hy], i) => ctx[i ? "lineTo" : "moveTo"](offsetX + hx * cols * cellW, offsetY + hy * rows * cellH));
        ctx.closePath();
      }
      for (const line of settings.fingers || []) {
        line.forEach(([hx, hy], i) => ctx[i ? "lineTo" : "moveTo"](offsetX + hx * cols * cellW, offsetY + hy * rows * cellH));
      }
      if (settings.hand) {
        settings.hand.forEach(([hx, hy], i) => ctx[i ? "lineTo" : "moveTo"](offsetX + hx * cols * cellW, offsetY + hy * rows * cellH));
        ctx.closePath();
      }
      ctx.stroke();
    }
    ctx.restore();

    if (dark && !(document.body.classList.contains("opening-sequence") && t < floodEndTime)) drawBloom(W, H);
    drawLens(t, dark);
    ctx.restore();
  }

  // Build an independent, screen-wide character field.  Its positions are
  // distributed over the viewport (not over the portrait mask).  Portrait
  // destinations are only consulted once the calm-water phase has ended.
  function buildFloodParticles() {
    const W = window.innerWidth, H = window.innerHeight;
    const glyphs = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz@#$%&*+=?/\\[]{}<>!~^:;|_-";
    const tones = ["#e7c98a", "#9adbd5", "#c9d8e8", "#d7b6c7", "#f0dfc0"];

    const waveDuration = 3.25;       // the advancing tide crosses the room
    const impactDuration = 0.72;     // the leading edge strikes the far wall
    const reboundDuration = 2.35;    // reflected waves roll back through the room
    const settleDuration = 1.85;     // energy dissipates
    const calmPause = 0.9;           // visibly still before the singularity appears
    const vortexDuration = 2.65;     // the settled field spirals into a black hole
    const assemblyDuration = 4.9;   // the same characters emerge and form the portrait
    const impactStart = waveDuration;
    const reboundStart = impactStart + impactDuration;
    const settleStart = reboundStart + reboundDuration;
    const vortexStart = settleStart + settleDuration + calmPause;
    const assemblyStart = vortexStart + vortexDuration;
    floodEndTime = assemblyStart + assemblyDuration + 0.34;

    // Use at least enough particles to populate most of a viewport character
    // grid.  If the portrait contains more cells, every portrait cell still
    // receives one of these flood particles.
    const screenCapacity = Math.ceil(W / Math.max(1, cellW * 1.65)) *
                           Math.ceil(H / Math.max(1, cellH * 1.65));
    const particleCount = Math.max(cells.length, Math.ceil(screenCapacity * 0.72));
    const floodCols = Math.ceil(Math.sqrt(particleCount * W / Math.max(1, H)));
    const floodRows = Math.ceil(particleCount / floodCols);

    floodParticles = new Array(particleCount);
    for (let index = 0; index < particleCount; index++) {
      const col = index % floodCols;
      const row = Math.floor(index / floodCols);
      const seed = hash(index, 113);
      // Jittered grid sampling gives a dense, even field without portrait-shaped
      // holes or random clumps.  Each glyph is already part of the flood.
      const sx = ((col + 0.12 + hash(index, 114) * 0.76) / floodCols) * W;
      const sy = ((row + 0.12 + hash(index, 115) * 0.76) / floodRows) * H;
      const phase = hash(index, 116) * Math.PI * 2;
      const restX = sx;
      const restY = sy;
      const assemblyDelay = hash(index, 119) * 0.28;
      const destinationIndex = index < cells.length ? index : -1;

      floodParticles[index] = {
        sx, sy, phase, restX, restY, seed,
        assemblyDelay, destinationIndex,
        glyph: glyphs[Math.floor(hash(index, 121) * glyphs.length)],
        color: tones[Math.floor(hash(index, 122) * tones.length)],
        alpha: 0.74 + hash(index, 124) * 0.26,
        swirl: (hash(index, 125) - 0.5) * 2,
        drift: 0.65 + hash(index, 126) * 0.7,
      };

      if (destinationIndex >= 0) {
        // A portrait cell remains hidden until its own flood character arrives.
        cells[destinationIndex].floodArrival = assemblyStart + assemblyDelay + assemblyDuration;
      }
    }

    // Keep the timeline available to the renderer without tying it to portrait
    // geometry or a timer that can drift out of sync.
    floodTimeline = {
      waveDuration, impactDuration, reboundDuration, settleDuration,
      calmPause, vortexDuration, assemblyDuration, impactStart, reboundStart, settleStart,
      vortexStart, assemblyStart,
    };
  }

  // The character tide advances from right to left, strikes the left wall,
  // rebounds through the room, and loses energy until it is completely still.
  // Only after that quiet pause do those same glyphs reorganize into the portrait.
  let floodTimeline = null;

  // Curved tsunami crest: the front bends differently at different screen heights.
  // It is shared by particle reveal and the sentence being swept away.
  function tsunamiFrontAt(y, t, W, H) {
    const progress = clamp(t / (floodTimeline?.waveDuration || 3.25), 0, 1);
    const base = W * 1.04 - W * 1.16 * progress;
    const v = clamp(y / Math.max(1, H), 0, 1);
    const bow = Math.sin(v * Math.PI * 2.0 + t * 0.72) * W * 0.075
      + Math.sin(v * Math.PI * 4.0 - t * 0.48) * W * 0.022;
    return base + bow;
  }

  // The gap the black hole tears open in space: a hairline vertical rip that
  // widens from almost nothing into the full event-horizon disc. gapQ 0..1.
  const GAP_OPEN = 0.42;   // fraction of the vortex phase spent cracking open
  function drawSingularity(cx, cy, W, H, q) {
    const gapQ = smooth(0, GAP_OPEN, q);
    if (gapQ <= 0.003) return;                     // nothing yet: not born
    // Hairline rip: barely a couple of pixels tall at birth, easing open.
    const gapH = Math.max(1.5, Math.min(W, H) * (0.004 + easeOut(gapQ) * 0.115));
    const gapW = Math.max(0.6, Math.min(W, H) * 0.016 * (0.35 + gapQ * 0.65));
    const jitter = (1 - gapQ) * 2.2;
    // The disc radius grows out of the gap only after it has cracked open.
    const born = smooth(GAP_OPEN * 0.55, GAP_OPEN, q);
    const pulse = 0.5 + 0.5 * Math.sin(q * Math.PI * 5.0);
    const radius = Math.max(18, Math.min(W, H) * (0.055 + q * 0.018)) * born;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-0.32 + q * 0.42);
    // Soft accretion glow and two thin rotating rings.
    const glow = ctx.createRadialGradient(0, 0, radius * 0.25, 0, 0, radius * 3.6);
    glow.addColorStop(0, "rgba(0,0,0,0.98)");
    glow.addColorStop(0.30, `rgba(8,10,24,${0.92 - q * 0.12})`);
    glow.addColorStop(0.52, `rgba(93,190,194,${0.12 + pulse * 0.08})`);
    glow.addColorStop(0.72, "rgba(194,151,105,0.035)");
    glow.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(0, 0, radius * 3.6, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = `rgba(143,211,210,${0.26 + pulse * 0.16})`;
    ctx.lineWidth = Math.max(1, radius * 0.045);
    ctx.beginPath(); ctx.ellipse(0, 0, radius * 2.05, radius * 0.72, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = `rgba(231,201,138,${0.22 + pulse * 0.14})`;
    ctx.lineWidth = Math.max(0.8, radius * 0.025);
    ctx.beginPath(); ctx.ellipse(0, 0, radius * 1.55, radius * 0.48, 0, 0, Math.PI * 2); ctx.stroke();
    // Event horizon: a genuinely dark centre, not a bright flash.
    const core = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
    core.addColorStop(0, "#000000");
    core.addColorStop(0.78, "#010207");
    core.addColorStop(1, "rgba(2,5,13,0.94)");
    ctx.fillStyle = core;
    ctx.beginPath(); ctx.arc(0, 0, radius, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    // The glowing seam of the rip itself: a thin, trembling vertical crack
    // that is all you see at first — the "tiny gap" before the hole exists.
    if (born < 0.98) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.globalAlpha = (1 - born) * 0.95;
      ctx.strokeStyle = `rgba(160,225,222,${0.55 + pulse * 0.35})`;
      ctx.lineWidth = Math.max(0.8, gapW);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(Math.sin(q * 40) * jitter * 0.4, -gapH / 2);
      ctx.quadraticCurveTo(Math.sin(q * 60) * jitter, 0, Math.sin(q * 47 + 1) * jitter * 0.4, gapH / 2);
      ctx.stroke();
      ctx.restore();
      ctx.globalAlpha = 1;
    }
  }

  function drawCodeFlood(t, W, H) {
    if (t < 0 || t >= floodEndTime ||
        !document.body.classList.contains("opening-sequence") ||
        !floodParticles.length || !floodTimeline) return;

    const {
      waveDuration, impactDuration, reboundDuration, settleDuration,
      calmPause, vortexDuration, assemblyDuration, impactStart, reboundStart, settleStart,
      vortexStart, assemblyStart,
    } = floodTimeline;
    const settleEnd = settleStart + settleDuration;
    const assemblyTime = t - assemblyStart;
    const easeInOut = (v) => {
      const q = clamp(v, 0, 1);
      return q * q * (3 - 2 * q);
    };

    ctx.save();
    ctx.textBaseline = "top";
    ctx.font = `600 ${Math.max(5, cellH * 0.92)}px ${FONT}`;

    if (t >= vortexStart && t < assemblyStart + 0.38) {
      const vortexQ = clamp((t - vortexStart) / vortexDuration, 0, 1);
      ctx.save();
      if (t >= assemblyStart) ctx.globalAlpha = 1 - smooth(assemblyStart, assemblyStart + 0.38, t);
      drawSingularity(W * 0.5, H * 0.5, W, H, vortexQ);
      ctx.restore();
    }

    for (const particle of floodParticles) {
      let x, y;
      let glyph = particle.glyph;
      let color = particle.color;
      let alpha = particle.alpha;
      const u = particle.sx / Math.max(1, W);
      const v = particle.sy / Math.max(1, H);
      const broad = Math.sin(u * Math.PI * 2.15 + particle.phase);
      const fine = Math.sin(u * Math.PI * 5.2 + v * 2.4 + particle.phase * 1.7);
      const cross = Math.sin(t * 2.1 + particle.phase) * W * 0.012 * particle.drift;
      // Exact end-of-advance coordinates are reused by the impact phase so
      // the water never jumps when one phase hands off to the next.
      const impactBaseX = particle.sx
        + Math.sin(waveDuration * 2.1 + particle.phase) * W * 0.012 * particle.drift
        - W * 0.014 * waveDuration;
      const impactBaseY = particle.sy
        + broad * H * 0.065 + fine * H * 0.024
        + Math.sin(waveDuration * 7.2 + particle.phase * 2.2) * H * 0.008;

      if (t < waveDuration) {
        // A broad advancing front carries a full-height sheet of characters.
        const front = tsunamiFrontAt(particle.sy, t, W, H);
        const band = W * 0.105;
        const reveal = smooth(front - band, front + band, particle.sx);
        if (reveal <= 0.005) continue;

        const crest = Math.exp(-Math.pow((particle.sx - front) / (W * 0.062), 2));
        const verticalWave = broad * H * 0.065 + fine * H * 0.024;
        const ripple = Math.sin(t * 7.2 + particle.phase * 2.2) * H * 0.008;
        const curl = Math.sin(particle.sy / Math.max(1, H) * Math.PI * 2 + t * 0.72);
        x = particle.sx + cross - W * 0.014 * t + curl * crest * W * 0.012;
        y = particle.sy + verticalWave + ripple - crest * H * 0.018;
        alpha *= reveal * (0.70 + crest * 0.38);
      } else if (t < reboundStart) {
        // Impact: the leading edge reaches the left wall.  The compressed
        // wave curls upward and begins travelling back into the room.
        const q = clamp((t - impactStart) / impactDuration, 0, 1);
        const impact = Math.sin(q * Math.PI);
        const reflectedFront = W * (0.025 + q * 0.24);
        const crest = Math.exp(-Math.pow((particle.sx - reflectedFront) / (W * 0.13), 2));
        const wallWeight = Math.exp(-particle.sx / Math.max(1, W * 0.22));
        const compression = Math.sin((1 - u) * Math.PI * 2.2 + particle.phase);
        x = impactBaseX + W * (0.035 * crest + 0.018 * wallWeight) * impact
          + Math.sin(particle.phase + q * 5) * W * 0.009 * impact;
        y = impactBaseY - H * (0.045 * crest + 0.022 * wallWeight) * impact
          + compression * H * 0.018 * impact;
        alpha *= 0.96;
      } else if (t < settleStart) {
        // The reflected sheet rolls from the left wall across the screen.
        // Several wave bands overlap, with corner curls and diminishing energy.
        const q = clamp((t - reboundStart) / reboundDuration, 0, 1);
        const front = W * (0.22 + q * 1.05);
        const crestA = Math.exp(-Math.pow((particle.sx - front) / (W * 0.14), 2));
        const crestB = Math.exp(-Math.pow((particle.sx - (front - W * 0.19)) / (W * 0.2), 2));
        const energy = 1 - easeInOut(q);
        const pulse = Math.sin(q * Math.PI);
        const corner = Math.exp(-(
          (Math.min(particle.sx, W - particle.sx) / (W * 0.2)) ** 2 +
          (Math.min(particle.sy, H - particle.sy) / (H * 0.2)) ** 2
        ));
        const roll = Math.sin(q * Math.PI * 2.1 + particle.phase);
        const baseX = impactBaseX + (particle.restX - impactBaseX) * easeInOut(q);
        const baseY = impactBaseY + (particle.restY - impactBaseY) * easeInOut(q);
        x = baseX + (W * 0.055 * crestA + W * 0.022 * crestB) * energy * pulse
          + Math.sin(particle.phase + q * 7) * W * 0.012 * energy * pulse;
        y = baseY + (H * 0.045 * crestA * roll + H * 0.025 * crestB)
          * energy * pulse * (1 + corner * 0.55);
        alpha *= 0.9 + energy * 0.1;
      } else if (t < settleEnd) {
        // Settling: the same field stays on screen while all wave motion damps
        // smoothly to zero.  No portrait geometry is involved in this phase.
        const q = clamp((t - settleStart) / settleDuration, 0, 1);
        const energy = 1 - easeInOut(q);
        const pulse = Math.sin(q * Math.PI);
        const dampedWave = Math.sin(particle.phase + q * 8.5) * energy * pulse;
        x = particle.restX + dampedWave * W * 0.012;
        y = particle.restY + Math.cos(particle.phase * 1.3 + q * 7.5) * energy * pulse * H * 0.012;
      } else if (t < vortexStart) {
        // Intentional calm pause: the entire field is completely still.
        x = particle.restX;
        y = particle.restY;
      } else if (t < assemblyStart) {
        // Black-hole phase: the exact flood glyphs spiral inward and accelerate
        // toward the event horizon. They are not replaced or regenerated.
        const q = clamp((t - vortexStart) / vortexDuration, 0, 1);
        // The suck-in cannot begin before the gap exists: characters tremble
        // in place while the rip tears open, then get pulled with accelerating
        // force, like air rushing into a vacuum.
        const gapQ = smooth(0, GAP_OPEN, q);
        const suck = smooth(GAP_OPEN * 0.62, 1, q);
        const tremble = (1 - gapQ) * (1 - gapQ);
        const attraction = easeInOut(suck);
        const cx = W * 0.5, cy = H * 0.5;
        const dx = particle.restX - cx, dy = particle.restY - cy;
        const startRadius = Math.hypot(dx, dy);
        const startAngle = Math.atan2(dy, dx);
        const spin = suck * (2.2 + particle.drift * 1.2) + suck * suck * 4.4 * particle.swirl;
        const remaining = Math.pow(1 - attraction, 1.12);
        const radius = startRadius * remaining + (2.5 + particle.seed * 9) * attraction;
        const angle = startAngle + spin;
        x = cx + Math.cos(angle) * radius
          + Math.sin(t * 21 + particle.phase * 3) * 3.2 * tremble;
        y = cy + Math.sin(angle) * radius * 0.78
          + Math.cos(t * 19 + particle.phase * 2) * 3.2 * tremble;
        // Glyphs dim only as they cross the event horizon, revealing the dark core.
        alpha *= 1 - smooth(0.66, 1, q) * 0.94;
      } else {
        // Characters emerge from the singularity and fan outward into the
        // portrait. This reuses the same particles and glyph identities.
        const cell = particle.destinationIndex >= 0 ? cells[particle.destinationIndex] : null;
        const q = clamp((assemblyTime - particle.assemblyDelay) / assemblyDuration, 0, 1);
        const eased = easeInOut(q);
        const cx = W * 0.5, cy = H * 0.5;
        const dx = particle.restX - cx, dy = particle.restY - cy;
        const startRadius = Math.hypot(dx, dy);
        const startAngle = Math.atan2(dy, dx);
        const spin = 2.2 + particle.drift * 1.2 + 4.4 * particle.swirl;
        const vortexRadius = 2.5 + particle.seed * 9;
        const vortexAngle = startAngle + spin;
        const vortexX = cx + Math.cos(vortexAngle) * vortexRadius;
        const vortexY = cy + Math.sin(vortexAngle) * vortexRadius * 0.78;

        if (!cell) {
          // Non-portrait surplus characters are absorbed into the core.
          x = vortexX;
          y = vortexY;
          alpha *= 1 - eased;
        } else {
          const curl = Math.sin(Math.PI * eased);
          const tx = offsetX + cell.c * cellW;
          const ty = offsetY + cell.r * cellH;
          x = vortexX + (tx - vortexX) * eased
            + curl * Math.sin(particle.phase) * W * 0.018;
          y = vortexY + (ty - vortexY) * eased
            + curl * Math.cos(particle.phase * 1.3) * H * 0.022;

          const morph = smooth(0.72, 1, q);
          if (morph > 0.05) {
            glyph = cell.ch;
            color = cell.color;
          }
          if (q >= 1) continue; // portrait cell takes over on this same frame
          alpha *= smooth(0, 0.13, q) * (0.92 + 0.08 * Math.sin(q * Math.PI));
        }
      }

      if (glyph === " " || x < -36 || x > W + 36 || y < -36 || y > H + 36) continue;
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.fillStyle = color;
      ctx.fillText(glyph, x, y);
    }

    ctx.restore();
    ctx.globalAlpha = 1;
  }

  // Faint drifting ASCII "fog" behind the portrait, brighter inside a beam of light.
  function drawBackdrop(t, motion, dark) {
    const S = stage;
    ctx.font = `${bg.h * 0.95}px ${FONT}`;
    ctx.textBaseline = "top";
    ctx.fillStyle = dark ? "rgb(112,190,190)" : "rgb(90,104,112)";
    const tm = t * motion;
    const openingFlood = document.body.classList.contains("opening-sequence") && t < floodEndTime;
    // Keep the opening clean: the first visible characters should be the
    // advancing tide, not a pre-existing background character layer.
    const fade = openingFlood ? 0 : smooth(0, 1.5, t);
    for (let r = 0; r < bg.rows; r++) {
      for (let c = 0; c < bg.cols; c++) {
        // During the opening flood, keep the backdrop continuous behind the
        // particles. Hiding it in the portrait mask creates a dark, portrait-
        // shaped hole before the portrait has actually formed.
        if (bg.skip[r * bg.cols + c] && !openingFlood) continue;
        // Layered waves = cheap smooth noise.
        const n = Math.sin(c * 0.09 + tm * 0.35) + Math.sin(r * 0.15 - tm * 0.25 + c * 0.03) +
                  Math.sin((c + r) * 0.05 + tm * 0.2);
        const v = (n + 3) / 6;                                   // 0..1
        // Diagonal beam from the top-left corner.
        const u = c / bg.cols, w = r / bg.rows;
        const beam = Math.exp(-Math.pow((u - 0.15 - w * 0.55) * 4.2, 2)) * (1 - w * 0.5);
        const level = v * (0.35 + beam * 0.9);
        if (level < 0.26) continue;
        ctx.globalAlpha = fade * clamp((level - 0.26) * (dark ? 0.9 : 0.6), 0, 0.45);
        ctx.fillText(BG_RAMP[clamp(Math.floor(level * BG_RAMP.length), 1, BG_RAMP.length - 1)], S.x + c * bg.w, S.y + r * bg.h);
      }
    }
    ctx.globalAlpha = 1;

    // Floating dust motes are held back until the tide has finished forming.
    if (!openingFlood) {
    ctx.fillStyle = dark ? "rgba(255,255,255,0.35)" : "rgba(0,0,0,0.2)";
    for (const d of dust) {
      const x = S.x + ((d.x + t * 0.004 * d.s) % 1) * S.w;
      const y = S.y + ((d.y - t * 0.006 * d.s + 1) % 1) * S.h + Math.sin(t * 0.5 + d.p) * 8;
      ctx.fillRect(x, y, d.s * 1.8, d.s * 1.8);
    }
    }
  }

  // Glow: a blurred copy of the frame added on top, so the white characters bloom
  // like a bright screen. Done at low resolution so it stays fast.
  const bloom = document.createElement("canvas");
  const bctx = bloom.getContext("2d");
  function drawBloom(W, H) {
    const bw = Math.ceil(W / 3), bh = Math.ceil(H / 3);
    if (bloom.width !== bw || bloom.height !== bh) { bloom.width = bw; bloom.height = bh; }
    bctx.drawImage(canvas, 0, 0, bloom.width, bloom.height);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = 0.6;
    ctx.filter = "blur(5px)";
    ctx.drawImage(bloom, 0, 0, W, H);
    ctx.restore();
  }

  // Finishing touches over the whole frame: vignette, film grain, fade from black.
  function drawLens(t, dark) {
    const S = stage, cx = S.x + S.w / 2, cy = S.y + S.h / 2;
    const vig = ctx.createRadialGradient(cx, cy, S.h * 0.45, cx, cy, S.w * 0.66);
    vig.addColorStop(0, "rgba(0,0,0,0)");
    vig.addColorStop(1, dark ? "rgba(0,0,0,0.6)" : "rgba(0,0,0,0.25)");
    ctx.fillStyle = vig;
    ctx.fillRect(S.x, S.y, S.w, S.h);

    if (grain) {
      ctx.save();
      ctx.globalAlpha = dark ? 0.05 : 0.06;
      ctx.globalCompositeOperation = "overlay";
      ctx.translate(Math.random() * 160, Math.random() * 160);
      ctx.fillStyle = grain;
      ctx.fillRect(S.x - 160, S.y - 160, S.w + 160, S.h + 160);
      ctx.restore();
    }

    const fadeIn = 1 - smooth(0, 1.2, t);
    if (fadeIn > 0) { ctx.fillStyle = `rgba(0,0,0,${fadeIn})`; ctx.fillRect(S.x, S.y, S.w, S.h); }
  }

  // ---------- Personal opening sequence ----------
  // The opening line remains until the leading edge of the character tide
  // reaches the centre and sweeps it away.
  const opening = document.getElementById("opening");
  const openingMessage = document.querySelector(".opening-message");
  let openingChars = [];
  if (openingMessage) {
    const originalLine = openingMessage.textContent || "";
    openingMessage.innerHTML = Array.from(originalLine).map((ch) => {
      const safe = ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === " " ? "&nbsp;" : ch;
      const cls = ch === "." ? "opening-char opening-period" : "opening-char";
      return `<span class="${cls}" style="display:inline-block;will-change:transform,opacity,filter;transform-origin:50% 60%">${safe}</span>`;
    }).join("");
    openingChars = Array.from(openingMessage.querySelectorAll(".opening-char"));
  }
  if (opening && window.PORTRAIT_SRC) document.body.classList.add("opening-sequence");

  // ---------- Loading photos ----------
  function load(src, newSettings) {
    const img = new Image();
    img.onload = () => {
      image = img;
      if (newSettings) settings = newSettings;
      const isOpening = document.body.classList.contains("opening-sequence");
      startTime = performance.now() + (isOpening ? 1200 : 0);
      build();
    };
    img.src = src;
  }

  // ---------- Choosing a photo in the browser ----------
  // Nothing is uploaded anywhere: the photo is read and drawn right here on your computer.
  const welcome = document.getElementById("welcome");
  const toast = document.getElementById("toast");
  const showToast = (html) => { toast.innerHTML = html; toast.hidden = !html; };

  function loadFile(file) {
    if (!file || !file.type.startsWith("image/")) return;
    const reader = new FileReader();
    reader.onload = () => {
      // A new photo: keep the wind/clothing defaults, but eyes and hand are unknown until set up.
      const base = window.PORTRAIT_SETTINGS || {};
      load(reader.result, { face: base.face || { x: 0.5, y: 0.42, w: 0.18, h: 0.28 }, wind: base.wind });
      if (welcome) welcome.hidden = true;
      showToast("Photo loaded. Press <b>C</b> and click your eyes and chin to switch on blinking and eye-tracking.");
      setTimeout(() => { if (!calib) showToast(""); }, 8000);
    };
    reader.readAsDataURL(file);
  }
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => { e.preventDefault(); loadFile(e.dataTransfer.files[0]); });
  const picker = document.getElementById("picker");
  if (picker) picker.addEventListener("change", () => loadFile(picker.files[0]));

  // ---------- Set-up mode (press C): click left eye, right eye, chin ----------
  let calib = null;
  const CALIB_STEPS = ["the centre of the eye on the <b>left</b> of the screen",
                       "the centre of the eye on the <b>right</b> of the screen",
                       "the <b>bottom of the chin</b>"];
  function startCalib() {
    if (!image) return;
    calib = { pts: [] };
    startTime = performance.now() - 60000;   // skip the intro so the camera stands still
    showToast(`Set-up 1/3: click ${CALIB_STEPS[0]}. <i>(Esc to cancel)</i>`);
  }
  function calibClick(x, y) {
    // The camera is still during set-up, so screen → photo is a simple mapping.
    calib.pts.push([(x - offsetX) / (cols * cellW), (y - offsetY) / (rows * cellH)]);
    const n = calib.pts.length;
    if (n < 3) { showToast(`Set-up ${n + 1}/3: click ${CALIB_STEPS[n]}.`); return; }
    const [[lx, ly], [rx, ry], [, chinY]] = calib.pts;
    const dx = Math.abs(rx - lx), eyeY = (ly + ry) / 2, aspect = image.width / image.height;
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const ew = r3(dx * 0.45), eh = r3(dx * 0.45 * aspect * 0.42);
    const eyesSet = [{ x: r3(lx), y: r3(ly), w: ew, h: eh }, { x: r3(rx), y: r3(ry), w: ew, h: eh }];
    const faceSet = { x: r3((lx + rx) / 2), y: r3(eyeY + (chinY - eyeY) * 0.25), w: r3(dx), h: r3((chinY - eyeY) * 0.83) };
    settings = Object.assign({}, settings, { eyes: eyesSet, face: faceSet });
    calib = null;
    build();
    const code = `eyes: [\n    ${JSON.stringify(eyesSet[0])},\n    ${JSON.stringify(eyesSet[1])}\n  ],\n  face: ${JSON.stringify(faceSet)},`
      .replace(/"(\w+)":/g, "$1: ").replace(/,(?=\w)/g, ", ");
    if (navigator.clipboard) navigator.clipboard.writeText(code).catch(() => {});
    showToast(`Done! Blinking and eye-tracking are on. To keep these, paste into the settings in
      <b>my-portrait.js</b> (or portrait.js), replacing the eyes/face lines:<pre>${code}</pre>
      <i>Press D to check the green shapes. Click anywhere to close.</i>`);
    calib = { done: true };
  }

  // ---------- Interaction ----------
  const setMouse = (x, y) => {
    if (!mouse.active && mouse.presence < 0.05) { mouse.sx = x; mouse.sy = y; }  // no swoop in from far away
    mouse.x = x; mouse.y = y; mouse.active = true;
  };
  window.addEventListener("pointermove", (e) => setMouse(e.clientX, e.clientY));
  document.addEventListener("pointerleave", () => { mouse.active = false; });
  window.addEventListener("blur", () => { mouse.active = false; });
  window.addEventListener("pointerdown", (e) => {
    if (e.target.closest && e.target.closest("#welcome, #toast pre")) return;
    if (calib && calib.done) { calib = null; showToast(""); return; }
    if (calib) { calibClick(e.clientX, e.clientY); return; }
    setMouse(e.clientX, e.clientY);
    ripples.push({ x: e.clientX, y: e.clientY, t: (performance.now() - startTime) / 1000 });
  });
  window.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === "t") { theme = theme === "dark" ? "paper" : "dark"; localStorage.setItem("ascii-theme", theme); applyTheme(); }
    if (k === "s") {   // save the current frame
      const dpr = canvas.width / window.innerWidth;
      const out = document.createElement("canvas");
      out.width = Math.round(stage.w * dpr); out.height = Math.round(stage.h * dpr);
      out.getContext("2d").drawImage(canvas, stage.x * dpr, stage.y * dpr, out.width, out.height, 0, 0, out.width, out.height);
      const a = document.createElement("a");
      a.download = "animated-ascii-portrait.png"; a.href = out.toDataURL("image/png"); a.click();
    }
    if (k === "r") startTime = performance.now();
    if (k === "d") debug = !debug;
    if (k === "c") startCalib();
    if (k === "escape" && calib) { calib = null; showToast(""); }
  });
  let resizeTimer;
  window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(build, 150); });

  build();   // size the canvas right away, even before a photo is chosen
  if (window.PORTRAIT_SRC) load(window.PORTRAIT_SRC);
  else if (welcome) welcome.hidden = false;   // no photo yet: show the "choose a photo" screen
  requestAnimationFrame(frame);
})();
