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

/** Reusable scratch buffers for zero-allocation steady-state frames in `drawChatDots`. */
export interface ChatDotsScratch {
  keyToBucket: Map<number, number>;
  bucketFills: string[];
  bucketData: Float64Array[];
  bucketLengths: Int32Array;
  activeBuckets: Int32Array;
  bucketCapacity: number;
  // Column-invariant tables for even (0) and odd (1) hex rows.
  colCapacity: number;
  colGx0: Float64Array;
  colGx1: Float64Array;
  colRippleY0: Float64Array;
  colRippleY1: Float64Array;
  colNx0: Float64Array;
  colNx1: Float64Array;
  colPhaseX0: Float64Array;
  colPhaseX1: Float64Array;
  colEdge20: Float64Array;
  colEdge21: Float64Array;
  colRgb0: Int32Array;
  colRgb1: Int32Array;
}

const INITIAL_BUCKET_CAP = 64;
const INITIAL_BUCKET_DOTS = 64;
const INITIAL_COL_CAP = 128;

/** Module-level cache of packed 20-bit color key -> `rgba(r,g,b,a)` fill style string. */
const FILL_STYLE_CACHE = new Map<number, string>();

function getCachedFillStyle(packedKey: number): string {
  let fill = FILL_STYLE_CACHE.get(packedKey);
  if (fill === undefined) {
    const r = ((packedKey >> 15) & 31) << 3;
    const g = ((packedKey >> 10) & 31) << 3;
    const b = ((packedKey >> 5) & 31) << 3;
    const alpha = (packedKey & 31) / 20;
    fill = `rgba(${r},${g},${b},${alpha})`;
    FILL_STYLE_CACHE.set(packedKey, fill);
  }
  return fill;
}

/** Allocates a reusable scratch buffer set for `drawChatDots`. */
export function createChatDotsScratch(): ChatDotsScratch {
  return {
    keyToBucket: new Map<number, number>(),
    bucketFills: [],
    bucketData: [],
    bucketLengths: new Int32Array(INITIAL_BUCKET_CAP),
    activeBuckets: new Int32Array(INITIAL_BUCKET_CAP),
    bucketCapacity: INITIAL_BUCKET_CAP,
    colCapacity: INITIAL_COL_CAP,
    colGx0: new Float64Array(INITIAL_COL_CAP),
    colGx1: new Float64Array(INITIAL_COL_CAP),
    colRippleY0: new Float64Array(INITIAL_COL_CAP),
    colRippleY1: new Float64Array(INITIAL_COL_CAP),
    colNx0: new Float64Array(INITIAL_COL_CAP),
    colNx1: new Float64Array(INITIAL_COL_CAP),
    colPhaseX0: new Float64Array(INITIAL_COL_CAP),
    colPhaseX1: new Float64Array(INITIAL_COL_CAP),
    colEdge20: new Float64Array(INITIAL_COL_CAP),
    colEdge21: new Float64Array(INITIAL_COL_CAP),
    colRgb0: new Int32Array(INITIAL_COL_CAP),
    colRgb1: new Int32Array(INITIAL_COL_CAP),
  };
}

function ensureColumnCapacity(scratch: ChatDotsScratch, needed: number): void {
  if (needed <= scratch.colCapacity) return;
  let cap = scratch.colCapacity;
  while (cap < needed) cap *= 2;
  scratch.colCapacity = cap;
  scratch.colGx0 = new Float64Array(cap);
  scratch.colGx1 = new Float64Array(cap);
  scratch.colRippleY0 = new Float64Array(cap);
  scratch.colRippleY1 = new Float64Array(cap);
  scratch.colNx0 = new Float64Array(cap);
  scratch.colNx1 = new Float64Array(cap);
  scratch.colPhaseX0 = new Float64Array(cap);
  scratch.colPhaseX1 = new Float64Array(cap);
  scratch.colEdge20 = new Float64Array(cap);
  scratch.colEdge21 = new Float64Array(cap);
  scratch.colRgb0 = new Int32Array(cap);
  scratch.colRgb1 = new Int32Array(cap);
}

function ensureBucketCapacity(scratch: ChatDotsScratch, needed: number): void {
  if (needed <= scratch.bucketCapacity) return;
  let cap = scratch.bucketCapacity;
  while (cap < needed) cap *= 2;
  const nextLengths = new Int32Array(cap);
  nextLengths.set(scratch.bucketLengths);
  const nextActive = new Int32Array(cap);
  nextActive.set(scratch.activeBuckets);
  scratch.bucketLengths = nextLengths;
  scratch.activeBuckets = nextActive;
  scratch.bucketCapacity = cap;
}

const defaultScratch = createChatDotsScratch();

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
  scratch: ChatDotsScratch = defaultScratch,
): number {
  if (level <= 0.01 || width <= 0 || height <= 0 || palette.length < 2) return 0;
  const t = timeSec;
  const invWidth = 1 / width;
  const invHeight = 1 / height;
  const vx0 = width * (0.3 + 0.18 * Math.sin(t * 0.21));
  const vx1 = width * (0.72 + 0.16 * Math.sin(t * 0.17 + 2));
  const vy0 = height * (0.72 + 0.08 * Math.sin(t * 0.3));
  const vy1 = height * (0.66 + 0.1 * Math.cos(t * 0.26));
  const spin0 = 0.9 + 0.35 * Math.sin(t * 0.5);
  const spin1 = -(0.9 + 0.35 * Math.sin(t * 0.5 + 1));
  const r2 = (Math.min(width, 520) * 0.42) ** 2;
  const invR2 = 1 / r2;
  const rowStep = pitch * 0.866;
  const span = palette.length - 1;
  const xLimit = width + pitch;
  const yLimit = height + pitch;
  const t07 = t * 0.7;
  const t08 = t * 0.8;
  const t06 = t * 0.6;
  const t09 = t * 0.9;
  const tColorShift = t * 0.06;
  const inv045 = 1 / 0.45;

  // Precompute column-only math once for even (parity 0) and odd (parity 1) rows.
  const estCols = Math.ceil(xLimit / pitch) + 1;
  ensureColumnCapacity(scratch, estCols);

  const {
    colGx0,
    colGx1,
    colRippleY0,
    colRippleY1,
    colNx0,
    colNx1,
    colPhaseX0,
    colPhaseX1,
    colEdge20,
    colEdge21,
    colRgb0,
    colRgb1,
  } = scratch;

  let colCount0 = 0;
  for (let gx = 0; gx < xLimit; gx += pitch) {
    const gxNorm = gx * invWidth;
    colGx0[colCount0] = gx;
    colRippleY0[colCount0] = 2.5 * Math.cos(gx * 0.04 - t07);
    colNx0[colCount0] = 0.5 + 0.25 * Math.sin(gx * 0.021 + t08);
    colPhaseX0[colCount0] = gx * 0.008;
    const edge = Math.max(Math.abs(gxNorm - 0.5) * 2 - 0.55, 0) * inv045;
    colEdge20[colCount0] = edge * edge * 0.4;
    const pos = ((gxNorm * span * 0.75 + tColorShift) % span + span) % span;
    const i0 = Math.floor(pos);
    const f = pos - i0;
    const c0 = palette[i0];
    const c1 = palette[i0 + 1 < span ? i0 + 1 : span];
    const r5 = (Math.round(c0[0] + (c1[0] - c0[0]) * f) >> 3) & 31;
    const g5 = (Math.round(c0[1] + (c1[1] - c0[1]) * f) >> 3) & 31;
    const b5 = (Math.round(c0[2] + (c1[2] - c0[2]) * f) >> 3) & 31;
    colRgb0[colCount0] = (r5 << 15) | (g5 << 10) | (b5 << 5);
    colCount0 += 1;
  }

  let colCount1 = 0;
  for (let gx = pitch * 0.5; gx < xLimit; gx += pitch) {
    const gxNorm = gx * invWidth;
    colGx1[colCount1] = gx;
    colRippleY1[colCount1] = 2.5 * Math.cos(gx * 0.04 - t07);
    colNx1[colCount1] = 0.5 + 0.25 * Math.sin(gx * 0.021 + t08);
    colPhaseX1[colCount1] = gx * 0.008;
    const edge = Math.max(Math.abs(gxNorm - 0.5) * 2 - 0.55, 0) * inv045;
    colEdge21[colCount1] = edge * edge * 0.4;
    const pos = ((gxNorm * span * 0.75 + tColorShift) % span + span) % span;
    const i0 = Math.floor(pos);
    const f = pos - i0;
    const c0 = palette[i0];
    const c1 = palette[i0 + 1 < span ? i0 + 1 : span];
    const r5 = (Math.round(c0[0] + (c1[0] - c0[0]) * f) >> 3) & 31;
    const g5 = (Math.round(c0[1] + (c1[1] - c0[1]) * f) >> 3) & 31;
    const b5 = (Math.round(c0[2] + (c1[2] - c0[2]) * f) >> 3) & 31;
    colRgb1[colCount1] = (r5 << 15) | (g5 << 10) | (b5 << 5);
    colCount1 += 1;
  }

  const { keyToBucket, bucketFills, bucketData } = scratch;
  let activeCount = 0;
  let count = 0;

  try {
    for (let gy = 0, row = 0; gy < yLimit; gy += rowStep, row += 1) {
      const ey = gy * invHeight;
      const env = Math.pow(Math.max(0, (ey - 0.08) / 0.92), 1.9);
      if (env < 0.015) continue;

      const rippleX = 3 * Math.sin(gy * 0.045 + t09);
      const dy0 = gy - vy0;
      const dy0Sq = dy0 * dy0;
      const sideY = ey * 1.6 < 1 ? ey * 1.6 : 1;
      const nPhaseY = gy * 0.033 - t06;

      const odd = (row & 1) !== 0;
      const colCount = odd ? colCount1 : colCount0;
      const colGx = odd ? colGx1 : colGx0;
      const colRippleY = odd ? colRippleY1 : colRippleY0;
      const colNx = odd ? colNx1 : colNx0;
      const colPhaseX = odd ? colPhaseX1 : colPhaseX0;
      const colEdge2 = odd ? colEdge21 : colEdge20;
      const colRgb = odd ? colRgb1 : colRgb0;

      for (let col = 0; col < colCount; col += 1) {
        const gx = colGx[col];
        // Swirl around the two wandering vortices.
        let dx = gx - vx0;
        let a = spin0 * Math.exp(-(dx * dx + dy0Sq) * invR2);
        let c = Math.cos(a);
        let s = Math.sin(a);
        let x = vx0 + dx * c - dy0 * s;
        let y = vy0 + dx * s + dy0 * c;

        dx = x - vx1;
        const dy1 = y - vy1;
        a = spin1 * Math.exp(-(dx * dx + dy1 * dy1) * invR2);
        c = Math.cos(a);
        s = Math.sin(a);
        x = vx1 + dx * c - dy1 * s + rippleX;
        y = vy1 + dx * s + dy1 * c + colRippleY[col];

        const n = colNx[col] + 0.25 * Math.sin(nPhaseY + colPhaseX[col]);
        const side = colEdge2[col] * sideY;
        const rawIntensity = (env * (0.45 + 0.75 * n) + side) * level;
        const intensity = rawIntensity < 1 ? rawIntensity : 1;
        const r = maxRadius * intensity;
        if (r < 0.28) continue;

        const alphaIdx = Math.round((0.18 + 0.62 * intensity) * 20) & 31;
        const packedKey = colRgb[col] | alphaIdx;

        let bucketId = keyToBucket.get(packedKey);
        if (bucketId === undefined) {
          bucketId = bucketData.length;
          ensureBucketCapacity(scratch, bucketId + 1);
          keyToBucket.set(packedKey, bucketId);
          bucketFills.push(getCachedFillStyle(packedKey));
          bucketData.push(new Float64Array(INITIAL_BUCKET_DOTS * 3));
          scratch.bucketLengths[bucketId] = 0;
        }

        const len = scratch.bucketLengths[bucketId];
        if (len === 0) {
          scratch.activeBuckets[activeCount] = bucketId;
          activeCount += 1;
        }

        let buf = bucketData[bucketId];
        if (len + 3 > buf.length) {
          const grown = new Float64Array(buf.length * 2);
          grown.set(buf);
          buf = grown;
          bucketData[bucketId] = grown;
        }
        buf[len] = x;
        buf[len + 1] = y;
        buf[len + 2] = r;
        scratch.bucketLengths[bucketId] = len + 3;
        count += 1;
      }
    }

    const { bucketLengths, activeBuckets } = scratch;
    for (let k = 0; k < activeCount; k += 1) {
      const bucketId = activeBuckets[k];
      const len = bucketLengths[bucketId];
      const buf = bucketData[bucketId];
      ctx.fillStyle = bucketFills[bucketId];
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
  } finally {
    const { bucketLengths, activeBuckets } = scratch;
    for (let k = 0; k < activeCount; k += 1) {
      bucketLengths[activeBuckets[k]] = 0;
    }
  }

  return count;
}
