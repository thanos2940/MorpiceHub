#!/usr/bin/env node
/**
 * Generates `frontend/dist/precache-manifest.json` listing all built assets
 * under `dist/assets` so the service worker can precache every lazy route,
 * shared chunk, widget chunk, guide scene, and guide locale for full offline use.
 *
 * Emits scope-relative paths (`assets/<file>`) so the manifest stays
 * subpath-agnostic under both `/` and `/hub/`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDistDir = path.resolve(__dirname, "..", "dist");

const PRECACHE_EXTENSIONS = new Set([
  ".js",
  ".css",
  ".woff2",
  ".woff",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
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

export function generateSwManifest(distDir = defaultDistDir) {
  const assetsDir = path.join(distDir, "assets");
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`dist/assets directory not found: ${assetsDir} — run \`vite build\` first`);
  }

  const assets = walkFiles(assetsDir)
    .filter((filePath) => {
      const ext = path.extname(filePath).toLowerCase();
      return PRECACHE_EXTENSIONS.has(ext);
    })
    .map((filePath) => path.relative(distDir, filePath).split(path.sep).join("/"))
    .sort((a, b) => a.localeCompare(b));

  const manifestPath = path.join(distDir, "precache-manifest.json");
  const payload = { assets };
  fs.writeFileSync(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  return { manifestPath, count: assets.length, assets };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const targetDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultDistDir;
  const { manifestPath, count } = generateSwManifest(targetDir);
  console.log(`Generated ${path.relative(process.cwd(), manifestPath)} with ${count} assets`);
}
