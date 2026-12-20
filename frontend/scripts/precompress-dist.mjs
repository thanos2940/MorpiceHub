#!/usr/bin/env node
/**
 * Precompresses compressible text assets in `frontend/dist` into `.br`
 * (Brotli quality 11, text mode) and `.gz` (gzip level 9) sidecar files.
 *
 * Uses only Node built-in modules (`node:zlib`) so Docker and direct LAN
 * builds stay dependency-free. Skips already-compressed binary assets and
 * omits any sidecar that is not strictly smaller than the raw file.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDistDir = path.resolve(__dirname, "..", "dist");

export const COMPRESSIBLE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".html",
  ".svg",
  ".json",
  ".webmanifest",
  ".txt",
  ".xml",
  ".map",
]);

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function removeIfExists(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }
}

export function precompressDirectory(distDir = defaultDistDir) {
  if (!fs.existsSync(distDir)) {
    throw new Error(`Dist directory not found: ${distDir}`);
  }

  const files = walkFiles(distDir);
  let checked = 0;
  let brWritten = 0;
  let gzWritten = 0;
  let totalRawBytes = 0;
  let totalBrBytes = 0;
  let totalGzBytes = 0;

  for (const filePath of files) {
    const ext = path.extname(filePath).toLowerCase();
    if (!COMPRESSIBLE_EXTENSIONS.has(ext)) {
      continue;
    }

    const raw = fs.readFileSync(filePath);
    if (raw.length === 0) {
      removeIfExists(`${filePath}.br`);
      removeIfExists(`${filePath}.gz`);
      continue;
    }

    checked += 1;
    totalRawBytes += raw.length;

    const br = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
    if (br.length < raw.length) {
      fs.writeFileSync(`${filePath}.br`, br);
      brWritten += 1;
      totalBrBytes += br.length;
    } else {
      removeIfExists(`${filePath}.br`);
      totalBrBytes += raw.length;
    }

    const gz = zlib.gzipSync(raw, { level: 9 });
    if (gz.length < raw.length) {
      fs.writeFileSync(`${filePath}.gz`, gz);
      gzWritten += 1;
      totalGzBytes += gz.length;
    } else {
      removeIfExists(`${filePath}.gz`);
      totalGzBytes += raw.length;
    }
  }

  return {
    checked,
    brWritten,
    gzWritten,
    totalRawBytes,
    totalBrBytes,
    totalGzBytes,
  };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const targetDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultDistDir;
  const stats = precompressDirectory(targetDir);
  const rawKB = (stats.totalRawBytes / 1024).toFixed(2);
  const gzKB = (stats.totalGzBytes / 1024).toFixed(2);
  const brKB = (stats.totalBrBytes / 1024).toFixed(2);
  console.log(
    `Precompressed ${stats.checked} assets (${stats.brWritten} .br, ${stats.gzWritten} .gz): ` +
      `${rawKB} kB raw -> ${gzKB} kB gzip -> ${brKB} kB brotli`,
  );
}
