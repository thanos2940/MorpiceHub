import type { DownloadItem } from "../api";

/**
 * Clean a raw torrent release name into a proper media title.
 * Examples:
 *   "Dune.Part.Two.2024.1080p.WEBRip.x264-GROUP" -> "Dune Part Two (2024)"
 *   "Severance.S02E01.1080p.WEB-DL.DDP5.1.Atmos.H.264-FLUX" -> "Severance - S02E01"
 */
export function cleanReleaseName(rawName: string): string {
  if (!rawName) return "Unknown";

  const name = rawName.trim();

  // 1. Check TV show pattern: Title.S01E02...
  const tvMatch = name.match(/^(.*?)[. _-]+[Ss](\d{1,2})[Ee](\d{1,2})(?:[. _-]+.*)?$/i);
  if (tvMatch) {
    const show = tvMatch[1].replace(/[._]/g, " ").trim();
    const s = parseInt(tvMatch[2], 10);
    const e = parseInt(tvMatch[3], 10);
    const sStr = s < 10 ? `0${s}` : `${s}`;
    const eStr = e < 10 ? `0${e}` : `${e}`;
    return `${show} - S${sStr}E${eStr}`;
  }

  // 2. Check Movie pattern: Title.2024.1080p...
  const movieMatch = name.match(/^(.*?)[. _-]+((?:19|20)\d{2})(?:[. _-]+.*)?$/i);
  if (movieMatch) {
    let movie = movieMatch[1].replace(/[._]/g, " ").trim();
    const year = movieMatch[2];
    if (movie.endsWith(year)) {
      movie = movie.slice(0, -year.length).trim();
    }
    return movie ? `${movie} (${year})` : `Movie (${year})`;
  }

  // 3. Fallback: Strip release scene tags
  let cleaned = name.replace(
    /[. _-]+(?:1080p|720p|2160p|480p|4k|uhd|web-?dl|webrip|bluray|bdrip|brrip|hdtv|x264|x265|hevc|avc|h\.?264|h\.?265|ddp5\.?1|aac|ac3|dts|atmos|truehd|remux|repack|proper|internal|extended|unrated|directors\.cut).*/i,
    "",
  );
  cleaned = cleaned.replace(/-[A-Za-z0-9_]+$/, "");
  cleaned = cleaned.replace(/[._]/g, " ").trim();
  return cleaned || name;
}

/**
 * Returns the cleanest display name for a download item.
 */
export function getCleanMediaTitle(download: DownloadItem): string {
  if (download.clean_title) return download.clean_title;
  if (download.title) return cleanReleaseName(download.title);
  return cleanReleaseName(download.name);
}

/**
 * Parses options out of assistant responses formatted as:
 * [Options: Item 1 | Item 2 | Item 3]
 *
 * Splits strictly on `|` so options containing commas stay intact.
 */
export function parseOptions(content: string): {
  cleanContent: string;
  options: string[];
} {
  if (!content) return { cleanContent: "", options: [] };

  const options: string[] = [];
  const optionRegex = /\[(?:Options?|options?|Choices?|choices?|Actions?|actions?|Επιλογές|επιλογές|Επιλογή|επιλογή):\s*([^\]]+)\]/gi;

  let match: RegExpExecArray | null;
  while ((match = optionRegex.exec(content)) !== null) {
    const rawList = match[1];
    const items = rawList
      .split("|")
      .map((s) => s.trim().replace(/^\*+|\*+$/g, "").trim())
      .filter(Boolean);
    options.push(...items);
  }

  // Strip completed [Options: ...] blocks
  let cleanContent = content.replace(/\[(?:Options?|options?|Choices?|choices?|Actions?|actions?|Επιλογές|επιλογές|Επιλογή|επιλογή):\s*[^\]]+\]/gi, "");

  // Also strip any partial trailing [Options: ... that is still streaming
  cleanContent = cleanContent.replace(/\[(?:Options?|options?|Choices?|choices?|Actions?|actions?|Επιλογές|επιλογές|Επιλογή|επιλογή):[^\]]*$/gi, "");

  // Models sometimes wrap the block ("[[Options: ...]]" or "**[Options: ...]**"),
  // which leaves stray brackets or bold markers behind once the inner match is
  // stripped. Clear that debris rather than rendering it.
  if (options.length > 0) {
    cleanContent = cleanContent.replace(/\*{0,2}\[\s*\]\*{0,2}/g, "");
  }

  return {
    cleanContent: cleanContent.trim(),
    options,
  };
}

/**
 * Turn a remaining-seconds count into something a non-technical reader can
 * act on. Deliberately vague at the extremes: "3h 47m" reads as precision the
 * estimate does not actually have.
 */
export function humanTimeLeft(seconds: number | null, lang: "el" | "en"): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;

  const minutes = Math.round(seconds / 60);
  if (minutes < 2) return lang === "el" ? "σχεδόν έτοιμο" : "almost done";
  if (minutes < 60) {
    return lang === "el" ? `${minutes} λεπτά` : `${minutes} min`;
  }

  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    if (lang === "el") return hours === 1 ? "περίπου 1 ώρα" : `περίπου ${hours} ώρες`;
    return hours === 1 ? "about 1 hour" : `about ${hours} hours`;
  }

  return lang === "el" ? "πάνω από μια μέρα" : "over a day";
}

/**
 * The requests API hands back an already-formatted countdown ("15m", "1h 10m",
 * "45s", "unknown") rather than seconds. Parse it back so it can be phrased the
 * same plain way as everywhere else instead of leaking "1h 10m" at the reader.
 */
export function humanEtaLabel(raw: string | null, lang: "el" | "en"): string | null {
  if (!raw || raw === "unknown") return null;

  let seconds = 0;
  const pattern = /(\d+)\s*([dhms])/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    const value = Number(match[1]);
    const unit = match[2];
    seconds +=
      unit === "d" ? value * 86400 : unit === "h" ? value * 3600 : unit === "m" ? value * 60 : value;
  }

  return seconds > 0 ? humanTimeLeft(seconds, lang) : null;
}
