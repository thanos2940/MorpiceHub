import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SW_CACHE_PREFIX = "morpicehub-pwa-";
export const SW_CACHE_PLACEHOLDER = "__BUILD_HASH__";
export const SW_CACHE_PLACEHOLDER_TOKEN = `${SW_CACHE_PREFIX}${SW_CACHE_PLACEHOLDER}`;

const HASH_LENGTH = 12;
const SIDECAR_EXTENSIONS = new Set([".br", ".gz"]);

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectSortedFiles(rootDir, subdir) {
  const startDir = path.join(rootDir, subdir);
  if (!fs.existsSync(startDir)) {
    return [];
  }

  const relPaths = [];
  const stack = [startDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SIDECAR_EXTENSIONS.has(ext)) {
          continue;
        }
        const relPosix = path.relative(rootDir, fullPath).split(path.sep).join("/");
        relPaths.push(relPosix);
      }
    }
  }

  relPaths.sort(compareCodePoints);
  return relPaths;
}

export function computeDistBuildHash(distDir) {
  const hash = crypto.createHash("sha256");

  const fixedFiles = ["index.html", "manifest.webmanifest"];
  const allRelPaths = [
    ...fixedFiles.filter((relPath) => fs.existsSync(path.join(distDir, relPath))),
    ...collectSortedFiles(distDir, "assets"),
    ...collectSortedFiles(distDir, "icons"),
  ];

  for (const relPath of allRelPaths) {
    const fullPath = path.join(distDir, ...relPath.split("/"));
    const content = fs.readFileSync(fullPath);
    hash.update(relPath);
    hash.update("\0");
    hash.update(String(content.length));
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }

  return hash.digest("hex").slice(0, HASH_LENGTH);
}

export function stampServiceWorkerCacheVersion(distDir) {
  const swPath = path.join(distDir, "sw.js");
  if (!fs.existsSync(swPath)) {
    throw new Error(`Service worker not found at ${swPath}`);
  }

  const swSource = fs.readFileSync(swPath, "utf8");
  if (!swSource.includes(SW_CACHE_PLACEHOLDER_TOKEN)) {
    throw new Error(
      `Expected placeholder "${SW_CACHE_PLACEHOLDER_TOKEN}" in ${swPath}`,
    );
  }

  const hash = computeDistBuildHash(distDir);
  const cacheName = `${SW_CACHE_PREFIX}${hash}`;
  const stampedSource = swSource.replaceAll(SW_CACHE_PLACEHOLDER_TOKEN, cacheName);
  fs.writeFileSync(swPath, stampedSource, "utf8");

  return { hash, cacheName, swPath };
}
