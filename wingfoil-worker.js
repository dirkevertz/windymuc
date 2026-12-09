// Wingfoiler-Erkennung für die Panomax-Kamera am Riemer See (läuft als Web Worker).
//
// Vorgehen (Standard für kleine Objekte vor einer festen Kamera):
// 1. Ausrichten: jedes Bild wird auf ein Referenzbild geschoben, weil das Panorama
//    von Bild zu Bild um bis zu ~40 px verrutscht – links und rechts vom Mast verschieden.
// 2. Hintergrund: für jeden Pixel der Median der Nachbarbilder (±40 min) und dessen
//    Streuung. Wo es glitzert, streut der Hintergrund stark, also steigt die Schwelle.
// 3. Treffer: deutlich hellere Flecken auf dem See, nicht zu flach (Glitzerstreifen),
//    nicht grün/gelb (Wiese in der Sonne) und nicht im Bild davor/danach an derselben
//    Stelle (Boot, Boje). Bilder mit sehr viel Unruhe (Spiegelungen) gelten als unklar.
//
// Abgestimmt an 16.11., 17.11. und 24.10.2026, geprüft an 18.11. und 04.12.2026.

const CAM = "https://panodata.panomax.com/cams/2027/";
const TILE_W = 1208; // Kachel der Auflösung "full"
const TILE_H = 1025;
const COL0 = 15; // erste der drei Kacheln (15, 16, 17), die den See zeigen
const FULL_W = 24160; // Panoramabreite "full" (20 × 1208)
const FULL_H = 4100;
const H2800_W = 16488; // Panoramabreite "h2800" (12 × 1374), die die Seite anzeigt
const H2800_H = 2800;
const H2800_TILE = 1374;

// Ausschnitt, der beide Seeteile samt Rand enthält (Koordinaten ab Kachel 15)
const REGION = { x0: 924, y0: 870, w: 2210, h: 320 };
const CY = 930;
const H = 200;
const M = 60; // Rand für das Ausrichten

// Seefläche im Referenzbild (16.11.2026 14:10), getrennt links und rechts vom Mast
const PARTS = [
  {
    cx: 984,
    w: 1200,
    N: [[276, 112], [476, 105], [676, 100], [826, 90], [926, 82], [1060, 76], [1168, 72]],
    S: [[276, 145], [426, 142], [576, 137], [726, 125], [776, 117], [851, 105], [926, 105], [1001, 100], [1060, 97], [1168, 92]],
  },
  { cx: 2434, w: 640, N: [[43, 60], [613, 37]], S: [[43, 98], [613, 79]] },
];
// Kantenbild der Referenz liegt im Repo (wingfoil-ref.bin.gz), damit die Erkennung nicht
// davon abhängt, wie lange Panomax alte Bilder aufhebt. Erzeugt aus den Kacheln vom
// 16.11.2026 14:10: je Seeteil |dL/dx| + |dL/dy| / 2 als Uint8, Fenster (w + 2M) × (H + 2M).
const REF_URL = "wingfoil-ref.bin.gz";

const Z_PIXEL = 4; // Pixel gilt als auffällig
const Z_BLOB = 5.9; // mittlere Stärke eines Flecks (hell oder dunkel); 6.2 übersah 16.11. 14:30 (6,0)
// Heller Wing und dunkler Fahrer dicht übereinander: dann reicht jedem Fleck eine geringere Stärke.
// 09.12. 14:50 fiel sonst durch: Wing 5,6 und Fahrer 5,5, 5 px untereinander.
const Z_PAIR = 5.0;
const PAIR_DX = 6;
const PAIR_DY = 10;
const UNRELIABLE = 0.02; // mehr als 2 % auffällige Seepixel → Bild unklar
const K = 4; // Nachbarbilder je Seite

const frameCache = new Map(); // Zeit (ms) → Promise<Frame|null>

function pad(n) {
  return ("0" + n).slice(-2);
}

function tileUrl(date, col, row) {
  return (
    CAM + date.getFullYear() + "/" + pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + "/" +
    pad(date.getHours()) + "-" + pad(date.getMinutes()) + "-00_full_" + col + "_" + row + ".jpg"
  );
}

// Downloads NICHT abbrechen: abgebrochene Downloads ließen in Chrome die gemeinsame Verbindung zu Panomax
// hängen, danach luden auch die normalen Bilder nicht mehr. Niedrige Priorität reicht, das Bild kommt trotzdem zuerst.
// Panomax drosselt, wenn zu viele Downloads auf einmal kommen – dann hängen auch die normalen Bilder der Seite.
// Darum höchstens 3 Kacheln gleichzeitig; Kacheln für verworfene Anfragen werden gar nicht erst geladen.
const MAX_PARALLEL = 3;
let active = 0;
const waiting = [];
let tileGen = 0; // steigt bei jedem Abbruch der Seite

async function loadTile(url) {
  const gen = tileGen;
  if (active >= MAX_PARALLEL) await new Promise((r) => waiting.push(r));
  active++;
  try {
    if (gen !== tileGen) return null; // inzwischen verworfen
    const res = await fetch(url, { priority: "low" });
    if (!res.ok) return null;
    return await createImageBitmap(await res.blob());
  } catch (e) {
    return null;
  } finally {
    active--;
    const next = waiting.shift();
    if (next) next();
  }
}

// Lädt die sechs Kacheln eines Zeitpunkts und behält nur den Seeausschnitt.
function loadFrame(date) {
  const key = date.getTime();
  if (!frameCache.has(key)) {
    // fehlende Bilder nicht merken: das neueste Bild kommt oft erst ein paar Minuten später
    const p = buildFrame(date)
      .catch(() => null)
      .then((f) => {
        if (!f) frameCache.delete(key);
        return f;
      });
    frameCache.set(key, p);
    // ~5 MB je Bild; 9 braucht eine Erkennung, der Rest hilft beim Blättern
    if (frameCache.size > 12) frameCache.delete(frameCache.keys().next().value);
  }
  return frameCache.get(key);
}

async function buildFrame(date) {
  const jobs = [];
  for (const col of [COL0, COL0 + 1, COL0 + 2])
    for (const row of [0, 1]) jobs.push(loadTile(tileUrl(date, col, row)).then((bmp) => ({ col, row, bmp })));
  const tiles = await Promise.all(jobs);
  if (tiles.some((t) => !t.bmp)) {
    tiles.forEach((t) => t.bmp && t.bmp.close());
    return null;
  }
  const canvas = new OffscreenCanvas(REGION.w, REGION.h);
  const ctx = canvas.getContext("2d");
  for (const t of tiles) {
    ctx.drawImage(t.bmp, (t.col - COL0) * TILE_W - REGION.x0, t.row * TILE_H - REGION.y0);
    t.bmp.close();
  }
  const d = ctx.getImageData(0, 0, REGION.w, REGION.h).data;
  const n = REGION.w * REGION.h;
  const f = { L: new Float32Array(n), R: new Uint8Array(n), G: new Uint8Array(n), B: new Uint8Array(n) };
  for (let i = 0; i < n; i++) {
    f.R[i] = d[i * 4];
    f.G[i] = d[i * 4 + 1];
    f.B[i] = d[i * 4 + 2];
    f.L[i] = (f.R[i] + f.G[i] + f.B[i]) / 3;
  }
  return f;
}

// Fenster eines Seeteils (mit Rand M) aus dem Ausschnitt
function window2(f, part) {
  const W2 = part.w + 2 * M;
  const H2 = H + 2 * M;
  const ox = part.cx - M - REGION.x0;
  const oy = CY - M - REGION.y0;
  const L = new Float32Array(W2 * H2);
  for (let y = 0; y < H2; y++) {
    const src = (y + oy) * REGION.w + ox;
    L.set(f.L.subarray(src, src + W2), y * W2);
  }
  return { L, W2, H2 };
}

function grad(L, w, h) {
  const g = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      g[i] = Math.abs(L[i + 1] - L[i - 1]) + Math.abs(L[i + w] - L[i - w]);
    }
  return g;
}

function down(a, w, h, k) {
  const w2 = (w / k) | 0;
  const h2 = (h / k) | 0;
  const o = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++)
    for (let x = 0; x < w2; x++) {
      let s = 0;
      for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) s += a[(y * k + dy) * w + x * k + dx];
      o[y * w2 + x] = s / (k * k);
    }
  return { a: o, w: w2, h: h2 };
}

function cost(r, g, w, h, dx, dy, m, step) {
  let s = 0;
  let n = 0;
  for (let y = m; y < h - m; y += step)
    for (let x = m; x < w - m; x += step) {
      const yy = y + dy;
      const xx = x + dx;
      if (yy < 0 || xx < 0 || yy >= h || xx >= w) continue;
      s += Math.abs(r[y * w + x] - g[yy * w + xx]);
      n++;
    }
  return s / n;
}

// Verschiebung des Bildes gegenüber der Referenz, grob auf 1/4 Auflösung, dann fein
function register(ref, win) {
  const { W2, H2 } = win;
  const gf = grad(win.L, W2, H2);
  const df = down(gf, W2, H2, 4);
  let best = [0, 0];
  let bc = Infinity;
  for (let dy = -10; dy <= 10; dy++)
    for (let dx = -13; dx <= 13; dx++) {
      const c = cost(ref.down.a, df.a, df.w, df.h, dx, dy, 10, 1);
      if (c < bc) {
        bc = c;
        best = [dx * 4, dy * 4];
      }
    }
  let fine = best;
  bc = Infinity;
  for (let dy = best[1] - 4; dy <= best[1] + 4; dy++)
    for (let dx = best[0] - 4; dx <= best[0] + 4; dx++) {
      const c = cost(ref.grad, gf, W2, H2, dx, dy, M, 2);
      if (c < bc) {
        bc = c;
        fine = [dx, dy];
      }
    }
  return fine;
}

function boxblur(a, w, h, r) {
  const o = new Float32Array(w * h);
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0;
    let n = 0;
    for (let x = -r; x < w; x++) {
      if (x + r < w) { s += a[y * w + x + r]; n++; }
      if (x - r - 1 >= 0) { s -= a[y * w + x - r - 1]; n--; }
      if (x >= 0) tmp[y * w + x] = s / n;
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    let n = 0;
    for (let y = -r; y < h; y++) {
      if (y + r < h) { s += tmp[(y + r) * w + x]; n++; }
      if (y - r - 1 >= 0) { s -= tmp[(y - r - 1) * w + x]; n--; }
      if (y >= 0) o[y * w + x] = s / n;
    }
  }
  return o;
}

function median(a) {
  const s = Float32Array.from(a).sort();
  return s[s.length >> 1];
}

function lerp(P, x) {
  for (let k = 0; k < P.length - 1; k++) {
    const [a, b] = P[k];
    const [c, d] = P[k + 1];
    if (x >= a && x <= c) return b + ((d - b) * (x - a)) / (c - a);
  }
  return null;
}

function lakeMask(part) {
  const W = part.w;
  const mask = new Uint8Array(W * H);
  const x0 = Math.max(0, part.N[0][0]);
  const x1 = Math.min(W - 1, part.N[part.N.length - 1][0]);
  for (let x = x0; x <= x1; x++) {
    const n = lerp(part.N, x);
    const s = lerp(part.S, x);
    if (n == null || s == null) continue;
    // 14 px über die Uferlinie: ein Segel ragt vor dem Ufer auf
    for (let y = Math.max(0, Math.ceil(n - 14)); y <= s - 4; y++) mask[y * W + x] = 1;
  }
  return mask;
}

// Ausgerichtetes Seeteil-Bild mit Hochpass (Helligkeit minus Umgebung)
function alignedPart(f, part, shift) {
  const W = part.w;
  const n = W * H;
  const a = { L: new Float32Array(n), R: new Uint8Array(n), G: new Uint8Array(n), B: new Uint8Array(n), shift };
  const ox = part.cx - REGION.x0;
  const oy = CY - REGION.y0;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const yy = y + oy + shift[1];
      const xx = x + ox + shift[0];
      if (yy < 0 || xx < 0 || yy >= REGION.h || xx >= REGION.w) continue;
      const j = yy * REGION.w + xx;
      const i = y * W + x;
      a.L[i] = f.L[j];
      a.R[i] = f.R[j];
      a.G[i] = f.G[j];
      a.B[i] = f.B[j];
    }
  const bl = boxblur(a.L, W, H, 8);
  a.hp = new Float32Array(n);
  for (let i = 0; i < n; i++) a.hp[i] = a.L[i] - bl[i];
  return a;
}

// Auffällige Flecken eines Bildes gegenüber seinen Nachbarn
function detect(part, mask, cur, nbs) {
  const W = part.w;
  const n = W * H;
  const z = new Float32Array(n);
  const buf = new Float32Array(nbs.length);
  const dev = new Float32Array(nbs.length);
  let hot = 0;
  let lake = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    for (let k = 0; k < nbs.length; k++) buf[k] = nbs[k].hp[i];
    const m = median(buf);
    for (let k = 0; k < nbs.length; k++) dev[k] = Math.abs(buf[k] - m);
    z[i] = (cur.hp[i] - m) / (median(dev) * 1.4826 + 4);
    lake++;
    if (Math.abs(z[i]) > Z_PIXEL) hot++;
  }
  const unreliable = hot / lake > UNRELIABLE;
  const seen = new Uint8Array(n);
  const hits = [];
  const weak = [];
  const cand = [];
  // hell (sg = 1) und dunkel (sg = −1): Wings gibt es in allen Farben, auf hellem Wasser auch dunkler als die Umgebung
  for (const sg of [1, -1])
  for (let i = 0; i < n; i++) {
    if (!mask[i] || sg * z[i] <= Z_PIXEL || seen[i]) continue;
    const stack = [i];
    seen[i] = 1;
    let cnt = 0, sx = 0, sy = 0, x0 = 1e9, x1 = 0, y0 = 1e9, y1 = 0, zs = 0, rs = 0, gs = 0, bs = 0;
    while (stack.length) {
      const j = stack.pop();
      cnt++;
      zs += sg * z[j];
      rs += cur.R[j];
      gs += cur.G[j];
      bs += cur.B[j];
      const jx = j % W;
      const jy = (j / W) | 0;
      sx += jx;
      sy += jy;
      if (jx < x0) x0 = jx;
      if (jx > x1) x1 = jx;
      if (jy < y0) y0 = jy;
      if (jy > y1) y1 = jy;
      for (const o of [-1, 1, -W, W, -W - 1, -W + 1, W - 1, W + 1]) {
        const q = j + o;
        if (q >= 0 && q < n && mask[q] && sg * z[q] > Z_PIXEL && !seen[q]) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    const zm = zs / cnt;
    const x = Math.round(sx / cnt);
    const y = Math.round(sy / cnt);
    if (cnt >= 5 && zm >= 5.5) cand.push({ x, y });
    const r = rs / cnt, g = gs / cnt, b = bs / cnt;
    const greenish = g >= r - 5 && g > b + 12; // Wiese in der Sonne
    const shapeOk = cnt >= 5 && cnt <= 200 && bw <= 22 && bh <= 26 && bh >= 2 && bw <= 3 * bh && !greenish;
    if (shapeOk && zm >= Z_BLOB) hits.push({ x, y, z: zm, x0, y0, x1, y1, dark: sg < 0 });
    else if (shapeOk && zm >= Z_PAIR) weak.push({ x, y, z: zm, x0, y0, x1, y1, dark: sg < 0 });
  }
  // schwacher heller und schwacher dunkler Fleck dicht beieinander → ein Wingfoiler (Wing + Fahrer)
  const used = new Set();
  for (const a of weak) {
    if (a.dark || used.has(a)) continue;
    const b = weak.find((b) => b.dark && !used.has(b) && Math.abs(b.x - a.x) <= PAIR_DX && Math.abs(b.y - a.y) <= PAIR_DY);
    if (!b) continue;
    used.add(a);
    used.add(b);
    const x0 = Math.min(a.x0, b.x0), y0 = Math.min(a.y0, b.y0), x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1);
    hits.push({ x: Math.round((a.x + b.x) / 2), y: Math.round((a.y + b.y) / 2), z: (a.z + b.z) / 2, x0, y0, x1, y1, dark: false, pair: true });
  }
  return { hits: unreliable ? [] : hits, cand, unreliable };
}

// Sonnenhöhe in Grad (NOAA-Näherung) – nach Sonnenuntergang gehen Laternen an
function sunElevation(date, lat, lon) {
  const rad = Math.PI / 180;
  const jd = date.getTime() / 86400000 + 2440587.5;
  const n = jd - 2451545.0;
  const L = (280.46 + 0.9856474 * n) % 360;
  const g = ((357.528 + 0.9856003 * n) % 360) * rad;
  const lambda = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const eps = (23.439 - 0.0000004 * n) * rad;
  const dec = Math.asin(Math.sin(eps) * Math.sin(lambda));
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda));
  const gmst = (18.697374558 + 24.06570982441908 * n) % 24;
  const ha = (gmst * 15 + lon) * rad - ra;
  return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad;
}

// Position im Bild "full" → Kachel und Pixel im Bild "h2800", das die Seite zeigt
function toH2800(fullX, fullY) {
  // Das h2800-Bild ist gegenüber dem hochaufgelösten um 3 px nach rechts versetzt (gemessen an 3 Tagen, 8 Stellen)
  const X = (fullX * H2800_W) / FULL_W + 3;
  const Y = (fullY * H2800_H) / FULL_H;
  const tile = Math.floor(X / H2800_TILE);
  return { tile, x: X - tile * H2800_TILE, y: Y };
}

// Vergrößerter, nachgeschärfter Ausschnitt um einen Treffer (für das Schild)
function zoom(f, cx, cy) {
  const w = 80, h = 50;
  const out = new Uint8ClampedArray(w * h * 4);
  const px = (x, y, c) => {
    const xx = Math.min(REGION.w - 1, Math.max(0, x));
    const yy = Math.min(REGION.h - 1, Math.max(0, y));
    const j = yy * REGION.w + xx;
    return c === 0 ? f.R[j] : c === 1 ? f.G[j] : f.B[j];
  };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = cx - w / 2 + x;
      const sy = cy - h / 2 + y;
      for (let c = 0; c < 3; c++) {
        const v = px(sx, sy, c);
        const m = (px(sx - 1, sy, c) + px(sx + 1, sy, c) + px(sx, sy - 1, c) + px(sx, sy + 1, c)) / 4;
        out[(y * w + x) * 4 + c] = v + 1.5 * (v - m);
      }
      out[(y * w + x) * 4 + 3] = 255;
    }
  return { w, h, data: out };
}

// Ganzer Seestreifen in voller Auflösung, bei Tageslicht nachgeschärft – die Seite legt ihn über das Bild
function sharpRegion(f, amount) {
  const W = REGION.w, Hh = REGION.h;
  const img = new ImageData(W, Hh);
  const out = img.data;
  const ch = [f.R, f.G, f.B];
  for (let y = 0; y < Hh; y++)
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const l = x > 0 ? i - 1 : i, r = x < W - 1 ? i + 1 : i, u = y > 0 ? i - W : i, d = y < Hh - 1 ? i + W : i;
      for (let c = 0; c < 3; c++) {
        const a = ch[c];
        out[i * 4 + c] = amount ? a[i] + amount * (a[i] - (a[l] + a[r] + a[u] + a[d]) / 4) : a[i];
      }
      out[i * 4 + 3] = 255;
    }
  const canvas = new OffscreenCanvas(W, Hh);
  canvas.getContext("2d").putImageData(img, 0, 0);
  return canvas.transferToImageBitmap();
}

let refPromise = null;
function loadRef() {
  if (!refPromise)
    refPromise = (async () => {
      const res = await fetch(REF_URL);
      if (!res.ok) throw new Error("Referenz fehlt: " + res.status);
      const raw = new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
      let off = 0;
      return PARTS.map((p) => {
        const W2 = p.w + 2 * M;
        const H2 = H + 2 * M;
        const g = new Float32Array(W2 * H2);
        for (let i = 0; i < g.length; i++) g[i] = raw[off + i] * 2;
        off += W2 * H2;
        return { grad: g, down: down(g, W2, H2, 4) };
      });
    })().catch((err) => {
      refPromise = null; // beim nächsten Mal neu versuchen
      throw err;
    });
  return refPromise;
}

const masks = PARTS.map(lakeMask);

let latestId = 0; // nur die neueste Anfrage wird zu Ende gerechnet
const ABORT = { status: "aborted" };

async function run(id, targetMs, nowMs) {
  const target = new Date(targetMs);
  if (sunElevation(target, 48.13, 11.69) < 1) return { status: "dark" };
  const ref = await loadRef();
  if (id !== latestId) return ABORT;
  const step = 10 * 60 * 1000;
  const load = (t) => loadFrame(new Date(t)).then((f) => (f ? { t, f } : null));
  // erst Ziel und bis zu K spätere Bilder, dann nur so viele frühere wie nötig
  const later = [];
  for (let k = 1; k <= K; k++) if (targetMs + k * step <= nowMs) later.push(targetMs + k * step);
  const [cur, ...afterAll] = await Promise.all([load(targetMs), ...later.map(load)]);
  if (id !== latestId) return ABORT;
  if (!cur) return { status: "noimage" };
  const after = afterAll.filter(Boolean);
  const earlier = [];
  for (let k = 1; k <= 2 * K - after.length; k++) earlier.push(targetMs - k * step);
  const before = (await Promise.all(earlier.map(load))).filter(Boolean).reverse();
  if (id !== latestId) return ABORT;
  if (before.length + after.length < K) return { status: "few" };
  const seq = [...before, cur, ...after];
  const ci = before.length;
  const result = [];
  let unreliable = false;
  PARTS.forEach((part, pi) => {
    const al = seq.map((x) => alignedPart(x.f, part, register(ref[pi], window2(x.f, part))));
    const others = (i) => al.filter((_, j) => j !== i);
    const det = detect(part, masks[pi], al[ci], others(ci));
    if (det.unreliable) unreliable = true;
    if (!det.hits.length) return;
    // Was im Bild davor oder danach an derselben Stelle liegt, ist kein Wingfoiler
    const nb = [];
    for (const j of [ci - 1, ci + 1]) if (j >= 0 && j < al.length) nb.push(...detect(part, masks[pi], al[j], others(j)).cand);
    for (const h of det.hits) {
      if (nb.some((c) => Math.abs(c.x - h.x) <= 5 && Math.abs(c.y - h.y) <= 5)) continue;
      const shift = al[ci].shift;
      const cx = part.cx + h.x + shift[0]; // Kachel-Koordinaten ab Kachel 15
      const cy = CY + h.y + shift[1];
      result.push({
        fx: cx,
        fy: cy,
        // Umriss des Flecks in Kachel-Koordinaten, damit der Kreis das ganze Objekt umfasst
        box: [cx + h.x0 - h.x, cy + h.y0 - h.y, cx + h.x1 - h.x, cy + h.y1 - h.y],
        z: h.z,
        dark: h.dark,
        zoom: zoom(cur.f, cx - REGION.x0, cy - REGION.y0),
      });
    }
  });
  result.sort((a, b) => b.z - a.z);
  // Segel und Brett/Fahrer können zwei Flecken ergeben: was dicht beieinander liegt, ist ein Wingfoiler
  const merged = [];
  for (const r of result) {
    const m = merged.find((m) => Math.abs(m.fx - r.fx) <= 30 && Math.abs(m.fy - r.fy) <= 30);
    if (!m) merged.push(r);
    else m.box = [Math.min(m.box[0], r.box[0]), Math.min(m.box[1], r.box[1]), Math.max(m.box[2], r.box[2]), Math.max(m.box[3], r.box[3])];
  }
  // Mitte und Größe des Umrisses im angezeigten Bild (h2800)
  for (const m of merged) {
    const [x0, y0, x1, y1] = m.box;
    m.pos = toH2800(COL0 * TILE_W + (x0 + x1) / 2, (y0 + y1) / 2);
    m.size = [((x1 - x0 + 1) * H2800_W) / FULL_W, ((y1 - y0 + 1) * H2800_H) / FULL_H];
    delete m.fx;
    delete m.fy;
    delete m.box;
  }
  // ohne alle späteren Bilder ist die Prüfung schwächer – das Ergebnis nicht dauerhaft merken
  // Seestreifen immer mitschicken; nachschärfen nur bei Tageslicht, in der Dämmerung verstärkt es nur das Rauschen
  const amount = sunElevation(target, 48.13, 11.69) >= 5 ? 1.2 : 0;
  const sharp = { bmp: sharpRegion(cur.f, amount), x: COL0 * TILE_W + REGION.x0, y: REGION.y0, w: REGION.w, h: REGION.h };
  return { status: unreliable ? "unclear" : "ok", hits: merged, sharp, partial: after.length < K };
}

self.onmessage = async (e) => {
  if (e.data.cancel) {
    latestId = -1; // laufende Rechnung verwerfen (angefangene Downloads laufen zu Ende und landen im Zwischenspeicher)
    tileGen++; // noch nicht begonnene Downloads auslassen
    return;
  }
  const { id, target, now } = e.data;
  latestId = id;
  let res;
  try {
    res = await run(id, target, now);
  } catch (err) {
    res = { status: "error", message: String(err) };
  }
  self.postMessage({ id, target, ...res }, res.sharp ? [res.sharp.bmp] : []);
};
