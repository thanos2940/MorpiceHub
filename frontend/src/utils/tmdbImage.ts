/**
 * Pure frontend TMDB poster URL resizing and responsive `srcSet` helpers.
 *
 * Detects `https://image.tmdb.org/t/p/<tier>/<path>` URLs and rewrites only
 * the `<tier>` segment while preserving paths, query strings, and hashes.
 * Non-TMDB URLs (TVDB, Plex Discover, local paths, etc.) pass through unchanged.
 */

export const TMDB_POSTER_WIDTHS = [92, 154, 185, 342] as const;
export const DEFAULT_TMDB_POSTER_TIER = "w185";
export const DEFAULT_POSTER_SIZES = "64px";

const TMDB_IMAGE_RE =
  /^(https:\/\/image\.tmdb\.org\/t\/p\/)(original|[wh]\d+)(\/[^/?#][^?#]*)([?#].*)?$/;

const TAILWIND_WIDTH_RE = /(?<![\w:-])w-(?:\[(\d+(?:\.\d+)?)px\]|(\d+(?:\.5)?))(?=$|\s)/;

export interface ResolvedPosterImage {
  isTmdb: boolean;
  src: string;
  srcSet?: string;
  sizes?: string;
  originalSrc: string;
}

/**
 * Derive a CSS `sizes` value from an explicit override or Tailwind width class
 * (e.g. `w-8` -> `32px`, `w-14` -> `56px`, `w-16` -> `64px`, `w-[56px]` -> `56px`).
 * Defaults to `64px` when no width class is found.
 */
export function inferPosterSizes(className?: string, explicitSizes?: string): string {
  const trimmed = explicitSizes?.trim();
  if (trimmed) return trimmed;

  if (className) {
    const match = TAILWIND_WIDTH_RE.exec(className);
    if (match) {
      const px = match[1] ? Number(match[1]) : Number(match[2]) * 4;
      if (Number.isFinite(px) && px > 0) {
        return `${Math.round(px)}px`;
      }
    }
  }

  return DEFAULT_POSTER_SIZES;
}

/**
 * Rewrite the TMDB size tier segment of a `https://image.tmdb.org/t/p/<tier>/<path>`
 * URL, preserving any query string or hash. Returns `null` for non-TMDB URLs.
 */
export function rewriteTmdbPosterUrl(url: string, tier: string): string | null {
  const match = TMDB_IMAGE_RE.exec(url);
  if (!match) return null;
  const [, prefix, , assetPath, suffix = ""] = match;
  return `${prefix}${tier}${assetPath}${suffix}`;
}

/**
 * Resolve responsive image attributes (`src`, `srcSet`, `sizes`) for a poster URL.
 * TMDB URLs are rewritten to `w185` with a `w92`–`w342` `srcSet`; non-TMDB URLs
 * are returned untouched without `srcSet` or `sizes`.
 */
export function resolveTmdbPosterImage(
  src: string,
  options?: { className?: string; sizes?: string },
): ResolvedPosterImage {
  const defaultSrc = rewriteTmdbPosterUrl(src, DEFAULT_TMDB_POSTER_TIER);
  if (!defaultSrc) {
    return {
      isTmdb: false,
      src,
      srcSet: undefined,
      sizes: undefined,
      originalSrc: src,
    };
  }

  const srcSet = TMDB_POSTER_WIDTHS.map(
    (width) => `${rewriteTmdbPosterUrl(src, `w${width}`)} ${width}w`,
  ).join(", ");

  return {
    isTmdb: true,
    src: defaultSrc,
    srcSet,
    sizes: inferPosterSizes(options?.className, options?.sizes),
    originalSrc: src,
  };
}
