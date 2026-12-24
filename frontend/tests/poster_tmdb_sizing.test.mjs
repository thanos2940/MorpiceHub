import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

class StubNode {
  constructor(nodeType, tagName = "") {
    this.nodeType = nodeType;
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
    this.childNodes = [];
    this.parentNode = null;
    this.ownerDocument = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.complete = false;
    this.naturalWidth = 0;
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get className() {
    return this.attributes.get("class") ?? "";
  }

  set className(val) {
    this.setAttribute("class", String(val ?? ""));
  }

  get src() {
    return this.attributes.get("src") ?? "";
  }

  set src(val) {
    if (val == null || val === "") {
      this.removeAttribute("src");
    } else {
      this.setAttribute("src", String(val));
    }
  }

  get srcset() {
    return this.attributes.get("srcset") ?? "";
  }

  set srcset(val) {
    if (val == null || val === "") {
      this.removeAttribute("srcset");
    } else {
      this.setAttribute("srcset", String(val));
    }
  }

  get sizes() {
    return this.attributes.get("sizes") ?? "";
  }

  set sizes(val) {
    if (val == null || val === "") {
      this.removeAttribute("sizes");
    } else {
      this.setAttribute("sizes", String(val));
    }
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child, before) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    const idx = before ? this.childNodes.indexOf(before) : -1;
    if (idx === -1) {
      this.childNodes.push(child);
    } else {
      this.childNodes.splice(idx, 0, child);
    }
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(name, value) {
    this.attributes.set(name.toLowerCase(), String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  removeAttribute(name) {
    this.attributes.delete(name.toLowerCase());
  }

  addEventListener(type, fn) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event) {
    const evt = {
      ...event,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const fn of this.listeners.get(event.type) ?? []) {
      fn.call(this, evt);
    }
    if (this.parentNode && event.bubbles) {
      this.parentNode.dispatchEvent(event);
    }
    return !evt.defaultPrevented;
  }

  querySelector(tag) {
    const upper = tag.toUpperCase();
    for (const child of this.childNodes) {
      if (child.nodeType === 1) {
        if (child.tagName === upper) return child;
        const found = child.querySelector(tag);
        if (found) return found;
      }
    }
    return null;
  }
}

class StubElement extends StubNode {
  constructor(tagName, ownerDocument) {
    super(1, tagName);
    this.ownerDocument = ownerDocument;
  }
}

class StubText extends StubNode {
  constructor(text, ownerDocument) {
    super(3, "#text");
    this.nodeValue = String(text);
    this.ownerDocument = ownerDocument;
  }
}

function installStubDom() {
  const doc = new StubNode(9, "#document");
  doc.ownerDocument = doc;
  doc.activeElement = null;
  doc.documentElement = new StubElement("html", doc);
  doc.documentElement.lang = "en";
  doc.body = new StubElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  doc.createElement = (tag) => new StubElement(tag, doc);
  doc.createElementNS = (_ns, tag) => new StubElement(tag, doc);
  doc.createTextNode = (text) => new StubText(text, doc);

  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.HTMLElement = StubElement;
  globalThis.HTMLIFrameElement = class extends StubElement {};
  globalThis.Node = StubNode;
  return doc;
}

const doc = installStubDom();

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const {
  DEFAULT_POSTER_SIZES,
  DEFAULT_TMDB_POSTER_TIER,
  TMDB_POSTER_WIDTHS,
  inferPosterSizes,
  resolveTmdbPosterImage,
  rewriteTmdbPosterUrl,
} = await server.ssrLoadModule("./src/utils/tmdbImage.ts");
const { FadeImage } = await server.ssrLoadModule("./src/components/FadeImage.tsx");
const { Poster } = await server.ssrLoadModule("./src/components/Poster.tsx");

test.after(() => server.close());

test("rewriteTmdbPosterUrl rewrites original, w500, and w342 TMDB URLs and preserves query strings", () => {
  assert.equal(
    rewriteTmdbPosterUrl("https://image.tmdb.org/t/p/original/abc123.jpg", "w185"),
    "https://image.tmdb.org/t/p/w185/abc123.jpg",
  );
  assert.equal(
    rewriteTmdbPosterUrl("https://image.tmdb.org/t/p/w500/xyz.png?token=1&foo=bar#hash", "w154"),
    "https://image.tmdb.org/t/p/w154/xyz.png?token=1&foo=bar#hash",
  );
  assert.equal(
    rewriteTmdbPosterUrl("https://image.tmdb.org/t/p/w342/poster.jpg", "w92"),
    "https://image.tmdb.org/t/p/w92/poster.jpg",
  );

  // Non-TMDB and malformed URLs return null
  assert.equal(rewriteTmdbPosterUrl("https://artworks.thetvdb.com/banners/posters/12345.jpg", "w185"), null);
  assert.equal(rewriteTmdbPosterUrl("https://metadata-static.plex.tv/1/gracenote/abc.jpg", "w185"), null);
  assert.equal(rewriteTmdbPosterUrl("/hub/api/poster/123", "w185"), null);
  assert.equal(rewriteTmdbPosterUrl("https://image.tmdb.org/t/p/original/", "w185"), null);
});

test("resolveTmdbPosterImage emits w185 src and w92/w154/w185/w342 srcSet for TMDB URLs, and leaves non-TMDB unchanged", () => {
  assert.equal(DEFAULT_TMDB_POSTER_TIER, "w185");
  assert.deepEqual([...TMDB_POSTER_WIDTHS], [92, 154, 185, 342]);
  assert.equal(DEFAULT_POSTER_SIZES, "64px");

  for (const tier of ["original", "w500", "w342"]) {
    const input = `https://image.tmdb.org/t/p/${tier}/dune.jpg?v=2`;
    const resolved = resolveTmdbPosterImage(input, { className: "h-20 w-14 rounded-lg" });
    assert.equal(resolved.isTmdb, true);
    assert.equal(resolved.src, "https://image.tmdb.org/t/p/w185/dune.jpg?v=2");
    assert.equal(
      resolved.srcSet,
      [
        "https://image.tmdb.org/t/p/w92/dune.jpg?v=2 92w",
        "https://image.tmdb.org/t/p/w154/dune.jpg?v=2 154w",
        "https://image.tmdb.org/t/p/w185/dune.jpg?v=2 185w",
        "https://image.tmdb.org/t/p/w342/dune.jpg?v=2 342w",
      ].join(", "),
    );
    assert.equal(resolved.sizes, "56px");
    assert.equal(resolved.originalSrc, input);
  }

  const tvdb = "https://artworks.thetvdb.com/banners/posters/79349-1.jpg";
  const nonTmdb = resolveTmdbPosterImage(tvdb, { className: "h-24 w-16 rounded-[10px]" });
  assert.equal(nonTmdb.isTmdb, false);
  assert.equal(nonTmdb.src, tvdb);
  assert.equal(nonTmdb.srcSet, undefined);
  assert.equal(nonTmdb.sizes, undefined);
  assert.equal(nonTmdb.originalSrc, tvdb);
});

test("inferPosterSizes derives CSS widths from Tailwind classes and honors explicit sizes", () => {
  assert.equal(inferPosterSizes("h-12 w-8 rounded-md"), "32px");
  assert.equal(inferPosterSizes("h-14 w-9 rounded-md"), "36px");
  assert.equal(inferPosterSizes("h-[60px] w-10 rounded-lg"), "40px");
  assert.equal(inferPosterSizes("h-16 w-11 rounded-lg"), "44px");
  assert.equal(inferPosterSizes("h-[72px] w-12 rounded-lg"), "48px");
  assert.equal(inferPosterSizes("h-20 w-14 rounded-lg"), "56px");
  assert.equal(inferPosterSizes("h-24 w-16 rounded-[10px]"), "64px");
  assert.equal(inferPosterSizes("h-20 w-[52px] rounded-lg"), "52px");
  assert.equal(inferPosterSizes("min-w-12 w-full rounded-lg"), "64px");
  assert.equal(inferPosterSizes(undefined), "64px");
  assert.equal(inferPosterSizes("h-24 w-16", "48px"), "48px");
});

test("Poster and FadeImage emit srcSet, sizes, loading='lazy', and decoding='async' for TMDB posters", () => {
  const tmdbOriginal = "https://image.tmdb.org/t/p/original/inception.jpg";
  const html = renderToStaticMarkup(
    React.createElement(Poster, {
      src: tmdbOriginal,
      alt: "Inception",
      className: "h-20 w-14 rounded-lg",
    }),
  );

  assert.match(html, /src="https:\/\/image\.tmdb\.org\/t\/p\/w185\/inception\.jpg"/);
  assert.match(html, /srcSet="https:\/\/image\.tmdb\.org\/t\/p\/w92\/inception\.jpg 92w, https:\/\/image\.tmdb\.org\/t\/p\/w154\/inception\.jpg 154w, https:\/\/image\.tmdb\.org\/t\/p\/w185\/inception\.jpg 185w, https:\/\/image\.tmdb\.org\/t\/p\/w342\/inception\.jpg 342w"/);
  assert.match(html, /sizes="56px"/);
  assert.match(html, /loading="lazy"/);
  assert.match(html, /decoding="async"/);
  assert.match(html, /alt="Inception"/);

  const nonTmdbHtml = renderToStaticMarkup(
    React.createElement(Poster, {
      src: "https://metadata-static.plex.tv/1/gracenote/show.jpg",
      alt: "Show",
      className: "h-24 w-16 rounded-[10px]",
    }),
  );
  assert.match(nonTmdbHtml, /src="https:\/\/metadata-static\.plex\.tv\/1\/gracenote\/show\.jpg"/);
  assert.doesNotMatch(nonTmdbHtml, /srcSet=/);
  assert.doesNotMatch(nonTmdbHtml, /sizes=/);
  assert.match(nonTmdbHtml, /loading="lazy"/);
  assert.match(nonTmdbHtml, /decoding="async"/);
});

test("FadeImage retries original TMDB URL once on error and hides broken image without infinite loop", () => {
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);

  const originalUrl = "https://image.tmdb.org/t/p/original/broken.jpg";
  let onErrorCalls = 0;

  act(() => {
    root.render(
      React.createElement(FadeImage, {
        src: originalUrl,
        alt: "Broken",
        className: "h-24 w-16 rounded-[10px]",
        onError: () => {
          onErrorCalls += 1;
        },
      }),
    );
  });

  // 1. Primary render uses rewritten w185 src and srcSet
  let img = container.querySelector("img");
  assert.ok(img, "Initial img should be mounted");
  assert.equal(img.getAttribute("src"), "https://image.tmdb.org/t/p/w185/broken.jpg");
  assert.ok(img.getAttribute("srcset")?.includes("/w154/broken.jpg 154w"));
  assert.equal(img.getAttribute("sizes"), "64px");
  assert.equal(onErrorCalls, 0);

  // 2. First error retries original URL once without srcSet/sizes
  act(() => {
    img.dispatchEvent({ type: "error", bubbles: false });
  });

  img = container.querySelector("img");
  assert.ok(img, "Fallback img should still be mounted for single retry");
  assert.equal(img.getAttribute("src"), originalUrl);
  assert.equal(img.getAttribute("srcset"), null);
  assert.equal(img.getAttribute("sizes"), null);
  assert.equal(onErrorCalls, 0);

  // 3. Second error hides broken img and fires onError once (no infinite loop)
  act(() => {
    img.dispatchEvent({ type: "error", bubbles: false });
  });

  assert.equal(container.querySelector("img"), null, "Broken img should be unmounted after fallback fails");
  assert.equal(onErrorCalls, 1);

  act(() => {
    root.unmount();
  });
  doc.body.removeChild(container);
});

test("Poster falls back to FilmIcon placeholder after TMDB primary and original retry both fail", () => {
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);

  const originalUrl = "https://image.tmdb.org/t/p/w500/missing.jpg";

  act(() => {
    root.render(
      React.createElement(Poster, {
        src: originalUrl,
        alt: "Missing",
        className: "h-20 w-14 rounded-lg",
      }),
    );
  });

  let img = container.querySelector("img");
  assert.ok(img);
  assert.equal(img.getAttribute("src"), "https://image.tmdb.org/t/p/w185/missing.jpg");

  // First failure -> retries original w500 URL
  act(() => {
    img.dispatchEvent({ type: "error", bubbles: false });
  });
  img = container.querySelector("img");
  assert.ok(img);
  assert.equal(img.getAttribute("src"), originalUrl);

  // Second failure -> renders FilmIcon fallback span with aria-hidden="true"
  act(() => {
    img.dispatchEvent({ type: "error", bubbles: false });
  });
  assert.equal(container.querySelector("img"), null);
  const svg = container.querySelector("svg");
  assert.ok(svg, "FilmIcon SVG placeholder should render after retry fails");

  act(() => {
    root.unmount();
  });
  doc.body.removeChild(container);
});

test("Admin ApprovalCard renders via Poster with h-20 w-14 rounded-lg instead of raw img", () => {
  // ApprovalCard lives in the lazily loaded Approvals tab.
  const adminSrc = fs.readFileSync(path.join(srcDir, "pages/admin/ApprovalsTab.tsx"), "utf8");
  assert.match(adminSrc, /import\s+\{\s*Poster\s*\}\s+from\s+"\.\.\/\.\.\/components\/Poster"/);

  const approvalIdx = adminSrc.indexOf("const ApprovalCard = memo(function ApprovalCard");
  assert.ok(approvalIdx !== -1, "ApprovalCard must exist in ApprovalsTab.tsx");
  const approvalSnippet = adminSrc.slice(approvalIdx, approvalIdx + 1200);

  assert.match(
    approvalSnippet,
    /<Poster[\s\S]*?src=\{item\.thumb\}[\s\S]*?alt=\{item\.title\}[\s\S]*?className="h-20 w-14 rounded-lg"/,
    "ApprovalCard must render Poster with className='h-20 w-14 rounded-lg'",
  );
  assert.doesNotMatch(approvalSnippet, /<img\b/, "ApprovalCard must not render a raw <img>");
});
