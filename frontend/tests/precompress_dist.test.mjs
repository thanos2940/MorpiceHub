import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { precompressDirectory } from "../scripts/precompress-dist.mjs";

test("precompressDirectory writes .br and .gz sidecars for compressible text assets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "morpicehub-precompress-"));
  try {
    const assetsDir = path.join(tmpDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });

    const jsContent = `export const message = "${"MorpiceHub ".repeat(200)}";\n`;
    const cssContent = `.card { color: #fff; background: #111; }\n`.repeat(120);
    const htmlContent = `<!doctype html><html><body>${"<div>hello</div>".repeat(60)}</body></html>\n`;

    const jsPath = path.join(assetsDir, "index-AbCd1234.js");
    const cssPath = path.join(assetsDir, "index-EfGh5678.css");
    const htmlPath = path.join(tmpDir, "index.html");
    const pngPath = path.join(tmpDir, "icon.png");
    const woff2Path = path.join(assetsDir, "font.woff2");
    const icoPath = path.join(tmpDir, "favicon.ico");
    const tinyPath = path.join(assetsDir, "tiny-12345678.js");

    fs.writeFileSync(jsPath, jsContent, "utf8");
    fs.writeFileSync(cssPath, cssContent, "utf8");
    fs.writeFileSync(htmlPath, htmlContent, "utf8");
    fs.writeFileSync(pngPath, Buffer.alloc(1024, 0x89));
    fs.writeFileSync(woff2Path, Buffer.alloc(1024, 0x77));
    fs.writeFileSync(icoPath, Buffer.alloc(1024, 0x00));
    fs.writeFileSync(tinyPath, "x;", "utf8");

    const stats = precompressDirectory(tmpDir);
    assert.equal(stats.checked, 4);

    for (const [filePath, expectedText] of [
      [jsPath, jsContent],
      [cssPath, cssContent],
      [htmlPath, htmlContent],
    ]) {
      const brPath = `${filePath}.br`;
      const gzPath = `${filePath}.gz`;
      assert.equal(fs.existsSync(brPath), true, `Missing ${brPath}`);
      assert.equal(fs.existsSync(gzPath), true, `Missing ${gzPath}`);

      const rawBytes = fs.statSync(filePath).size;
      const brBytes = fs.readFileSync(brPath);
      const gzBytes = fs.readFileSync(gzPath);

      assert.ok(brBytes.length < rawBytes, ".br should be smaller than raw");
      assert.ok(gzBytes.length < rawBytes, ".gz should be smaller than raw");
      assert.equal(zlib.brotliDecompressSync(brBytes).toString("utf8"), expectedText);
      assert.equal(zlib.gunzipSync(gzBytes).toString("utf8"), expectedText);
    }

    // Already-compressed binary files must not get sidecars.
    for (const binaryPath of [pngPath, woff2Path, icoPath]) {
      assert.equal(fs.existsSync(`${binaryPath}.br`), false);
      assert.equal(fs.existsSync(`${binaryPath}.gz`), false);
    }

    // Tiny text file whose compressed form is larger than raw must not get sidecars.
    assert.equal(fs.existsSync(`${tinyPath}.br`), false);
    assert.equal(fs.existsSync(`${tinyPath}.gz`), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
