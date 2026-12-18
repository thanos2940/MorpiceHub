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

/** Exponential easing rate (1/s) matching the previous 60Hz * 0.035 feel. */
export const DOT_LEVEL_EASE_RATE = 2.14;
/** Maximum delta-time step (s) so backgrounded tabs never cause a jump. */
export const MAX_DOT_DT_SEC = 0.1;

/** Frame-rate-independent exponential easing for dot field intensity. */
export function easeDotLevel(current: number, target: number, dtSec: number): number {
  const dt = Math.min(MAX_DOT_DT_SEC, Math.max(0, dtSec));
  if (dt === 0) return current;
  return current + (target - current) * (1 - Math.exp(-DOT_LEVEL_EASE_RATE * dt));
}

/**
 * Picks grid pitch and max dot radius for the viewport width. Narrow mobile
 * viewports use a wider pitch to halve per-frame dot work while keeping a
 * rich halftone feel.
 */
export function getDotFieldOptions(width: number, palette: readonly Rgb[]): DotFieldOptions {
  const wide = width >= 640;
  return {
    pitch: wide ? 8 : 10,
    maxRadius: wide ? 1.9 : 2.0,
    palette,
  };
}

const TAU = Math.PI * 2;
const fillStyleCache = new Map<number, string>();

function fillStyleForKey(key: number): string {
  let style = fillStyleCache.get(key);
  if (!style) {
    const r = ((key >> 15) & 31) << 3;
    const g = ((key >> 10) & 31) << 3;
    const b = ((key >> 5) & 31) << 3;
    const alpha = (key & 31) / 20;
    style = `rgba(${r},${g},${b},${alpha})`;
    fillStyleCache.set(key, style);
  }
  return style;
}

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
  if (level <= 0.01 || width <= 0 || height <= 0 || palette.length < 2) return 0;
  const t = timeSec;
  const vx0 = width * (0.3 + 0.18 * Math.sin(t * 0.21));
  const vx1 = width * (0.72 + 0.16 * Math.sin(t * 0.17 + 2));
  const vy0 = height * (0.72 + 0.08 * Math.sin(t * 0.3));
  const vy1 = height * (0.66 + 0.1 * Math.cos(t * 0.26));
  const spin0 = 0.9 + 0.35 * Math.sin(t * 0.5);
  const spin1 = -(0.9 + 0.35 * Math.sin(t * 0.5 + 1));
  const invR2 = -1 / ((Math.min(width, 520) * 0.42) ** 2);
  const invWidth = 1 / width;
  const rowStep = pitch * 0.866;
  const span = palette.length - 1;
  const buckets = new Map<number, number[]>();
  let count = 0;

  for (let gy = 0, row = 0; gy < height + pitch; gy += rowStep, row += 1) {
    const ey = gy / height;
    const env = Math.pow(Math.max(0, (ey - 0.08) / 0.92), 1.9);
    if (env < 0.015) continue;
    const rippleX = 3 * Math.sin(gy * 0.045 + t * 0.9);
    for (let gx = (row % 2) * pitch * 0.5; gx < width + pitch; gx += pitch) {
      let x = gx;
      let y = gy;
      // Swirl around the two wandering vortices.
      let dx = x - vx0;
      let dy = y - vy0;
      let a = spin0 * Math.exp((dx * dx + dy * dy) * invR2);
      let c = Math.cos(a);
      let s = Math.sin(a);
      x = vx0 + dx * c - dy * s;
      y = vy0 + dx * s + dy * c;
      dx = x - vx1;
      dy = y - vy1;
      a = spin1 * Math.exp((dx * dx + dy * dy) * invR2);
      c = Math.cos(a);
      s = Math.sin(a);
      x = vx1 + dx * c - dy * s + rippleX;
      y = vy1 + dx * s + dy * c + 2.5 * Math.cos(gx * 0.04 - t * 0.7);

      const nx = gx * invWidth;
      const n =
        0.5 + 0.25 * Math.sin(gx * 0.021 + t * 0.8) + 0.25 * Math.sin(gy * 0.033 - t * 0.6 + gx * 0.008);
      const edge = Math.max(Math.abs(nx - 0.5) * 2 - 0.55, 0) / 0.45;
      const side = edge * edge * Math.min(1, ey * 1.6) * 0.4;
      const intensity = Math.min(1, (env * (0.45 + 0.75 * n) + side) * level);
      const r = maxRadius * intensity;
      if (r < 0.28) continue;

      const pos = ((nx * span * 0.75 + t * 0.06) % span + span) % span;
      const i0 = Math.floor(pos);
      const f = pos - i0;
      const c0 = palette[i0];
      const c1 = palette[Math.min(span, i0 + 1)];
      // Quantise colour and alpha into a packed integer key to avoid per-dot
      // string allocations while batching dots into a handful of fills.
      const qr = Math.min(31, Math.max(0, Math.round(c0[0] + (c1[0] - c0[0]) * f) >> 3));
      const qg = Math.min(31, Math.max(0, Math.round(c0[1] + (c1[1] - c0[1]) * f) >> 3));
      const qb = Math.min(31, Math.max(0, Math.round(c0[2] + (c1[2] - c0[2]) * f) >> 3));
      const qa = Math.round((0.18 + 0.62 * intensity) * 20);
      const key = (qr << 15) | (qg << 10) | (qb << 5) | qa;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(x, y, r);
      count += 1;
    }
  }

  for (const [key, bucket] of buckets) {
    ctx.fillStyle = fillStyleForKey(key);
    ctx.beginPath();
    for (let i = 0; i < bucket.length; i += 3) {
      ctx.moveTo(bucket[i] + bucket[i + 2], bucket[i + 1]);
      ctx.arc(bucket[i], bucket[i + 1], bucket[i + 2], 0, TAU);
    }
    ctx.fill();
  }
  return count;
}
