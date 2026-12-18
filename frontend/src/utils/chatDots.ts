/**
 * Halftone dot field drawn over the Assistant's horizon glow (ChatStageDots).
 *
 * Dots sit on a hexagonal grid. Their size and opacity follow the light:
 * largest at the bottom edge and along the sides, shrinking to nothing as
 * they rise, so the field has no hard top edge. Two slow vortices wander
 * along the band and bend the rows into flowing swirls, with a gentle ripple
 * on top. Colours are white tinted by the palette and drift sideways with
 * the glow. Pure function of time so it can be tested and drawn statically.
 */

export type Rgb = readonly [number, number, number];

export interface DotFieldOptions {
  /** Grid spacing in CSS pixels. */
  pitch: number;
  /** Largest dot radius in CSS pixels. */
  maxRadius: number;
  /** White-tinted colours the dots pick up along the horizon (at least 2). */
  palette: readonly Rgb[];
}

/** Target intensity of the dot field for each stage phase. */
export const DOT_LEVELS = { idle: 0, thinking: 1, answering: 0.42, settling: 0 } as const;

const TAU = Math.PI * 2;

/** Parses `#rgb` / `#rrggbb` / `rgb(r g b)` / `rgb(r, g, b)` into a triplet. */
export function parseColor(value: string): Rgb | null {
  const v = value.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].replace(/./g, (c) => c + c) : hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(v);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

/** Mixes a colour toward white so dots read as light rather than paint. */
export function tintTowardWhite(rgb: Rgb, amount: number): Rgb {
  return [
    Math.round(rgb[0] + (255 - rgb[0]) * amount),
    Math.round(rgb[1] + (255 - rgb[1]) * amount),
    Math.round(rgb[2] + (255 - rgb[2]) * amount),
  ];
}

export interface DotSink {
  fillStyle: string | CanvasGradient | CanvasPattern;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, start: number, end: number): void;
  fill(): void;
}

const COLOR_SLOTS = 8;
const ALPHA_LEVELS = 5;
const TOTAL_BUCKETS = COLOR_SLOTS * ALPHA_LEVELS;

const paletteLutCache = new WeakMap<readonly Rgb[], string[]>();
const bucketLengths = new Int32Array(TOTAL_BUCKETS);
const bucketData: Float64Array[] = Array.from(
  { length: TOTAL_BUCKETS },
  () => new Float64Array(768),
);

let colCapacity = 0;
let colGx = new Float64Array(0);
let colDx0 = new Float64Array(0);
let colDx0Sq = new Float64Array(0);
let colRippleY = new Float64Array(0);
let colWaveX = new Float64Array(0);
let colCosB = new Float64Array(0);
let colSinB = new Float64Array(0);
let colSideBase = new Float64Array(0);
let colColorOffset = new Int32Array(0);

function ensureColCapacity(needed: number): void {
  if (needed <= colCapacity) return;
  const next = Math.max(needed, colCapacity * 2, 128);
  colCapacity = next;
  colGx = new Float64Array(next);
  colDx0 = new Float64Array(next);
  colDx0Sq = new Float64Array(next);
  colRippleY = new Float64Array(next);
  colWaveX = new Float64Array(next);
  colCosB = new Float64Array(next);
  colSinB = new Float64Array(next);
  colSideBase = new Float64Array(next);
  colColorOffset = new Int32Array(next);
}

function getPaletteLut(palette: readonly Rgb[]): string[] {
  const cached = paletteLutCache.get(palette);
  if (cached) return cached;
  const span = palette.length - 1;
  const lut = new Array<string>(TOTAL_BUCKETS);
  for (let ci = 0; ci < COLOR_SLOTS; ci += 1) {
    const pos = (ci / (COLOR_SLOTS - 1)) * span;
    const i0 = Math.floor(pos);
    const f = pos - i0;
    const c0 = palette[i0];
    const c1 = palette[Math.min(span, i0 + 1)];
    const r = Math.round(c0[0] + (c1[0] - c0[0]) * f);
    const g = Math.round(c0[1] + (c1[1] - c0[1]) * f);
    const b = Math.round(c0[2] + (c1[2] - c0[2]) * f);
    const base = ci * ALPHA_LEVELS;
    for (let ai = 0; ai < ALPHA_LEVELS; ai += 1) {
      const alpha = Math.round((0.18 + 0.62 * (ai / (ALPHA_LEVELS - 1))) * 100) / 100;
      lut[base + ai] = `rgba(${r},${g},${b},${alpha})`;
    }
  }
  paletteLutCache.set(palette, lut);
  return lut;
}

/**
 * Draws one frame of the dot field into `ctx` (already scaled to CSS pixels
 * and cleared). `level` (0–1) scales every dot, so the field grows and fades
 * with the stage. Returns the number of dots drawn.
 */
export function drawChatDots(
  ctx: DotSink,
  width: number,
  height: number,
  timeSec: number,
  level: number,
  { pitch, maxRadius, palette }: DotFieldOptions,
): number {
  if (level <= 0.01 || width <= 0 || height <= 0 || pitch <= 0 || palette.length < 2) return 0;
  const t = timeSec;
  const vx0 = width * (0.3 + 0.18 * Math.sin(t * 0.21));
  const vx1 = width * (0.72 + 0.16 * Math.sin(t * 0.17 + 2));
  const vy0 = height * (0.72 + 0.08 * Math.sin(t * 0.3));
  const vy1 = height * (0.66 + 0.1 * Math.cos(t * 0.26));
  const spin0 = 0.9 + 0.35 * Math.sin(t * 0.5);
  const spin1 = -(0.9 + 0.35 * Math.sin(t * 0.5 + 1));
  const r2 = (Math.min(width, 520) * 0.42) ** 2;
  const invR2 = -1 / r2;
  const cutoffSq = 12 * r2;
  const rowStep = pitch * 0.866;
  const span = palette.length - 1;
  const invWidth = 1 / width;
  const invHeight = 1 / height;
  const colorScale = (COLOR_SLOTS - 1) / span;
  const alphaMax = ALPHA_LEVELS - 1;
  const maxGx = width + pitch;
  const halfPitch = pitch * 0.5;
  const evenCount = Math.ceil(maxGx / pitch);
  const oddCount = maxGx > halfPitch ? Math.ceil((maxGx - halfPitch) / pitch) : 0;
  const totalCols = evenCount + oddCount;
  ensureColCapacity(totalCols);

  const tRippleY = t * 0.7;
  const tWaveX = t * 0.8;
  const tColor = t * 0.06;

  // Hoist column-invariant geometry, wave terms, and quantized colour lookups
  // once per frame across both even and odd hexagonal-grid column parities.
  let idx = 0;
  for (let parity = 0; parity < 2; parity += 1) {
    const startGx = parity === 0 ? 0 : halfPitch;
    const countForParity = parity === 0 ? evenCount : oddCount;
    for (let c = 0; c < countForParity; c += 1, idx += 1) {
      const gx = startGx + c * pitch;
      colGx[idx] = gx;
      const dx0 = gx - vx0;
      colDx0[idx] = dx0;
      colDx0Sq[idx] = dx0 * dx0;
      colRippleY[idx] = 2.5 * Math.cos(gx * 0.04 - tRippleY);
      colWaveX[idx] = 0.5 + 0.25 * Math.sin(gx * 0.021 + tWaveX);
      const bAngle = gx * 0.008;
      colCosB[idx] = Math.cos(bAngle);
      colSinB[idx] = Math.sin(bAngle);
      const u = gx * invWidth;
      const edge = Math.max(Math.abs(u - 0.5) * 2 - 0.55, 0) / 0.45;
      colSideBase[idx] = edge * edge * 0.4;
      const pos = (((u * span * 0.75 + tColor) % span) + span) % span;
      let colorIdx = Math.round(pos * colorScale);
      if (colorIdx >= COLOR_SLOTS) colorIdx = COLOR_SLOTS - 1;
      colColorOffset[idx] = colorIdx * ALPHA_LEVELS;
    }
  }

  bucketLengths.fill(0);
  const paletteLut = getPaletteLut(palette);
  let count = 0;

  for (let gy = 0, row = 0; gy < height + pitch; gy += rowStep, row += 1) {
    const ey = gy * invHeight;
    const env = Math.pow(Math.max(0, (ey - 0.08) / 0.92), 1.9);
    if (env < 0.015) continue;
    const rippleX = 3 * Math.sin(gy * 0.045 + t * 0.9);
    const rowA = gy * 0.033 - t * 0.6;
    const sinRowA = Math.sin(rowA);
    const cosRowA = Math.cos(rowA);
    const eySide = ey * 1.6 < 1 ? ey * 1.6 : 1;
    const dy0 = gy - vy0;
    const dy0Sq = dy0 * dy0;
    const startIdx = (row & 1) === 0 ? 0 : evenCount;
    const endIdx = (row & 1) === 0 ? evenCount : totalCols;

    for (let ci = startIdx; ci < endIdx; ci += 1) {
      const n = colWaveX[ci] + 0.25 * (sinRowA * colCosB[ci] + cosRowA * colSinB[ci]);
      let intensity = (env * (0.45 + 0.75 * n) + colSideBase[ci] * eySide) * level;
      if (intensity > 1) intensity = 1;
      const r = maxRadius * intensity;
      if (r < 0.28) continue;

      let x = colGx[ci];
      let y = gy;
      // Swirl around the two wandering vortices.
      const d0Sq = colDx0Sq[ci] + dy0Sq;
      if (d0Sq < cutoffSq) {
        const dx = colDx0[ci];
        const a = spin0 * Math.exp(d0Sq * invR2);
        const c = Math.cos(a);
        const s = Math.sin(a);
        x = vx0 + dx * c - dy0 * s;
        y = vy0 + dx * s + dy0 * c;
      }
      const dx1 = x - vx1;
      const dy1 = y - vy1;
      const d1Sq = dx1 * dx1 + dy1 * dy1;
      if (d1Sq < cutoffSq) {
        const a = spin1 * Math.exp(d1Sq * invR2);
        const c = Math.cos(a);
        const s = Math.sin(a);
        x = vx1 + dx1 * c - dy1 * s + rippleX;
        y = vy1 + dx1 * s + dy1 * c + colRippleY[ci];
      } else {
        x += rippleX;
        y += colRippleY[ci];
      }

      const ai = Math.round(intensity * alphaMax);
      const bi = colColorOffset[ci] + ai;
      const len = bucketLengths[bi];
      let buf = bucketData[bi];
      if (len + 3 > buf.length) {
        const grown = new Float64Array(buf.length * 2);
        grown.set(buf);
        buf = grown;
        bucketData[bi] = buf;
      }
      buf[len] = x;
      buf[len + 1] = y;
      buf[len + 2] = r;
      bucketLengths[bi] = len + 3;
      count += 1;
    }
  }

  const usePath2D =
    typeof Path2D === "function" &&
    typeof CanvasRenderingContext2D === "function" &&
    ctx instanceof CanvasRenderingContext2D;

  if (usePath2D) {
    const ctx2d = ctx as CanvasRenderingContext2D;
    for (let bi = 0; bi < TOTAL_BUCKETS; bi += 1) {
      const len = bucketLengths[bi];
      if (len === 0) continue;
      const buf = bucketData[bi];
      const path = new Path2D();
      for (let i = 0; i < len; i += 3) {
        const x = buf[i];
        const y = buf[i + 1];
        const r = buf[i + 2];
        path.moveTo(x + r, y);
        path.arc(x, y, r, 0, TAU);
      }
      ctx2d.fillStyle = paletteLut[bi];
      ctx2d.fill(path);
    }
  } else {
    for (let bi = 0; bi < TOTAL_BUCKETS; bi += 1) {
      const len = bucketLengths[bi];
      if (len === 0) continue;
      const buf = bucketData[bi];
      ctx.fillStyle = paletteLut[bi];
      ctx.beginPath();
      for (let i = 0; i < len; i += 3) {
        const x = buf[i];
        const y = buf[i + 1];
        const r = buf[i + 2];
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, TAU);
      }
      ctx.fill();
    }
  }
  return count;
}
