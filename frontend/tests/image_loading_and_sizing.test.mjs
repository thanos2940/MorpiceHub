import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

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
    this.tabIndex = 0;
    this.isConnected = false;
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

  get alt() {
    return this.attributes.get("alt") ?? "";
  }

  set alt(val) {
    this.setAttribute("alt", String(val ?? ""));
  }

  get id() {
    return this.attributes.get("id") ?? "";
  }

  set id(val) {
    this.setAttribute("id", String(val ?? ""));
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    child.isConnected = true;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child, before) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    child.isConnected = true;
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
      child.isConnected = false;
    }
    return child;
  }

  setAttribute(name, value) {
    this.attributes.set(name.toLowerCase(), String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name) {
    return this.attributes.has(name.toLowerCase());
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

  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  dispatchEvent(event) {
    const evt = {
      ...event,
      target: event.target ?? this,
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
      this.parentNode.dispatchEvent(evt);
    }
    return !evt.defaultPrevented;
  }

  querySelectorAll(selector) {
    const matches = [];
    const upper = selector.toUpperCase();
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (
            child.tagName === upper ||
            (selector === '[role="dialog"]' && child.getAttribute("role") === "dialog") ||
            (selector === '[role="img"]' && child.getAttribute("role") === "img")
          ) {
            matches.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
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
  doc.getElementById = (id) => {
    const find = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (child.getAttribute("id") === id) return child;
          const found = find(child);
          if (found) return found;
        }
      }
      return null;
    };
    return find(doc.documentElement);
  };

  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.HTMLElement = StubElement;
  globalThis.HTMLIFrameElement = class extends StubElement {};
  globalThis.Node = StubNode;
  if (typeof globalThis.addEventListener !== "function") {
    globalThis.addEventListener = () => {};
    globalThis.removeEventListener = () => {};
  }
  if (typeof globalThis.requestAnimationFrame !== "function") {
    globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  }
  return doc;
}

const doc = installStubDom();

const server = await createServer({
  root: frontendDir,
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});

const { Avatar } = await server.ssrLoadModule("/src/components/Avatar.tsx");
const { default: Markdown } = await server.ssrLoadModule("/src/components/Markdown.tsx");
const { default: DeviceFrame } = await server.ssrLoadModule("/src/components/DeviceFrame.tsx");
const { compressImageFile } = await server.ssrLoadModule("/src/pages/Chat.tsx");

test.after(async () => {
  await server.close();
});

function captureConsoleErrors(fn) {
  const errors = [];
  const origError = console.error;
  console.error = (...args) => {
    errors.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const result = fn();
    return { result, errors };
  } finally {
    console.error = origError;
  }
}

test("Avatar renders decoding='async' and fetchpriority='low' with zero React warnings and preserves initials fallback", () => {
  const userWithAvatar = {
    id: 1,
    username: "alice",
    email: "alice@example.com",
    role: "user",
    avatar_url: "https://plex.tv/users/abc/avatar",
  };

  const { result: html, errors: ssrErrors } = captureConsoleErrors(() =>
    renderToStaticMarkup(React.createElement(Avatar, { user: userWithAvatar, size: 34 })),
  );
  assert.deepEqual(ssrErrors, [], `Unexpected React SSR warnings: ${ssrErrors.join("\n")}`);
  assert.match(html, /<img\b/);
  assert.match(html, /\bsrc="https:\/\/plex\.tv\/users\/abc\/avatar"/);
  assert.match(html, /\balt=""/);
  assert.match(html, /\bwidth="34"/);
  assert.match(html, /\bheight="34"/);
  assert.match(html, /\bdecoding="async"/);
  assert.match(html, /\bfetchpriority="low"/);
  assert.match(html, /width:34px;height:34px/);

  // Client mount check for zero React DOM warnings
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  const { errors: clientErrors } = captureConsoleErrors(() => {
    act(() => {
      root.render(React.createElement(Avatar, { user: userWithAvatar, size: 60 }));
    });
  });
  assert.deepEqual(clientErrors, [], `Unexpected React client warnings: ${clientErrors.join("\n")}`);
  const img = container.querySelector("img");
  assert.ok(img, "Avatar must render an <img> when avatar_url is provided");
  assert.equal(img.getAttribute("decoding"), "async");
  assert.equal(img.getAttribute("fetchpriority"), "low");
  assert.equal(img.getAttribute("width"), "60");
  assert.equal(img.getAttribute("height"), "60");
  assert.equal(img.getAttribute("alt"), "");
  act(() => {
    root.unmount();
  });
  doc.body.removeChild(container);

  // Initials fallback when avatar_url is missing
  const fallbackHtml = renderToStaticMarkup(
    React.createElement(Avatar, {
      user: { id: 2, username: "maria", email: "", role: "user", avatar_url: null },
      size: 20,
    }),
  );
  assert.equal(fallbackHtml.includes("<img"), false, "Fallback should not render an <img>");
  assert.match(fallbackHtml, /<span\b[^>]*aria-hidden="true"[^>]*>M<\/span>/);
});

test("Markdown inline images render lazy loading, async decoding, low fetchpriority, and responsive bounds without React warnings", () => {
  const md = [
    '![Plex settings](https://example.com/plex.png "Settings screenshot")',
    "",
    "![Blocked](javascript:alert(1))",
  ].join("\n");

  const { result: html, errors } = captureConsoleErrors(() =>
    renderToStaticMarkup(
      React.createElement(
        StaticRouter,
        { location: "/hub/" },
        React.createElement(Markdown, { children: md }),
      ),
    ),
  );
  assert.deepEqual(errors, [], `Unexpected React SSR warnings: ${errors.join("\n")}`);
  assert.match(html, /<img\b/);
  assert.match(html, /\bsrc="https:\/\/example\.com\/plex\.png"/);
  assert.match(html, /\balt="Plex settings"/);
  assert.match(html, /\btitle="Settings screenshot"/);
  assert.match(html, /\bloading="lazy"/);
  assert.match(html, /\bdecoding="async"/);
  assert.match(html, /\bfetchpriority="low"/);
  assert.match(html, /\bclass="max-w-full h-auto rounded-xl"/);
  assert.equal(html.includes("javascript:"), false, "Unsafe image URLs must still be blocked");
});

test("DeviceFrame reserves aspect ratios and lazy-loads only when screenshotSrc is present, and keeps fluid height for mockups", () => {
  for (const [deviceType, expectedRatio] of [
    ["tv", "aspect-video"],
    ["mobile", "aspect-[9/16]"],
    ["web", "aspect-video"],
  ]) {
    const withShot = renderToStaticMarkup(
      React.createElement(DeviceFrame, {
        deviceType,
        screenshotSrc: "/hub/guides/shot.png",
        screenshotWidth: 1280,
        screenshotHeight: 720,
        altText: "Guide screenshot",
        lang: "en",
      }),
    );
    assert.match(withShot, /<img\b/, `${deviceType} with screenshotSrc should render <img>`);
    assert.match(withShot, /\bloading="lazy"/, `${deviceType} screenshot should be lazy loaded`);
    assert.match(withShot, /\bdecoding="async"/, `${deviceType} screenshot should decode async`);
    assert.match(withShot, /\bwidth="1280"/, `${deviceType} screenshot should forward width`);
    assert.match(withShot, /\bheight="720"/, `${deviceType} screenshot should forward height`);
    assert.ok(
      withShot.includes(expectedRatio),
      `${deviceType} with screenshot should include ${expectedRatio}`,
    );

    const withoutShot = renderToStaticMarkup(
      React.createElement(DeviceFrame, {
        deviceType,
        scene: "tv-quality-3",
        altText: "Mockup preview",
        lang: "el",
      }),
    );
    assert.equal(withoutShot.includes("<img"), false, `${deviceType} mockup should not render <img>`);
    assert.equal(
      withoutShot.includes("aspect-video"),
      false,
      `${deviceType} mockup must keep fluid height (no aspect-video)`,
    );
    assert.equal(
      withoutShot.includes("aspect-[9/16]"),
      false,
      `${deviceType} mockup must keep fluid height (no aspect-[9/16])`,
    );
    assert.match(withoutShot, /role="img"[^>]*aria-label="Mockup preview"/);
  }
});

test("DeviceFrame expanded lightbox omits loading='lazy' and image error falls back to fluid PlexMockup", () => {
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(
      React.createElement(DeviceFrame, {
        deviceType: "tv",
        screenshotSrc: "/hub/guides/tv.png",
        screenshotWidth: 1920,
        screenshotHeight: 1080,
        altText: "TV guide",
        highlightLabel: "Quality settings",
        lang: "en",
      }),
    );
  });

  // Inline screenshot has loading="lazy" and decoding="async"
  const inlineImg = container.querySelector("img");
  assert.ok(inlineImg, "Inline screenshot <img> should render");
  assert.equal(inlineImg.getAttribute("loading"), "lazy");
  assert.equal(inlineImg.getAttribute("decoding"), "async");
  assert.equal(inlineImg.getAttribute("width"), "1920");
  assert.equal(inlineImg.getAttribute("height"), "1080");
  assert.ok(
    inlineImg.parentNode.className.includes("aspect-video"),
    "Viewport container should reserve aspect-video while screenshot is active",
  );

  // Open expanded lightbox via Expand button
  const expandBtn = container.querySelector("button");
  assert.ok(expandBtn, "Expand button should exist for TV DeviceFrame");
  act(() => {
    expandBtn.dispatchEvent({ type: "click", bubbles: true });
  });

  const dialog = doc.body.querySelector('[role="dialog"]');
  assert.ok(dialog, "Expanded lightbox dialog should portal to document.body");
  const lightboxImg = dialog.querySelector("img");
  assert.ok(lightboxImg, "Lightbox should render expanded <img>");
  assert.equal(
    lightboxImg.getAttribute("loading"),
    null,
    "Expanded lightbox image must not use loading='lazy'",
  );
  assert.equal(lightboxImg.getAttribute("decoding"), "async");
  assert.equal(lightboxImg.getAttribute("width"), "1920");
  assert.equal(lightboxImg.getAttribute("height"), "1080");

  // Trigger image error -> falls back to PlexMockup and drops aspect-video
  const viewportDiv = inlineImg.parentNode;
  act(() => {
    inlineImg.dispatchEvent({ type: "error", bubbles: false });
  });
  assert.equal(container.querySelector("img"), null, "Broken screenshot should fall back to mockup");
  assert.ok(container.querySelector('[role="img"]'), "Fallback mockup should keep role='img'");
  assert.equal(
    viewportDiv.className.includes("aspect-video"),
    false,
    "Viewport container must remove aspect-video after screenshot error",
  );

  act(() => {
    root.unmount();
  });
  doc.body.removeChild(container);
});

test("Chat compressImageFile returns computed width and height for both passthrough and canvas-resized images", async () => {
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  const prevImage = globalThis.Image;
  const prevFileReader = globalThis.FileReader;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevCreateElement = doc.createElement;

  let nextDims = { naturalWidth: 640, naturalHeight: 480 };
  let revoked = 0;

  try {
    URL.createObjectURL = () => "blob:mock-image";
    URL.revokeObjectURL = () => {
      revoked += 1;
    };
    globalThis.Image = class MockImage {
      set src(_val) {
        this.naturalWidth = nextDims.naturalWidth;
        this.naturalHeight = nextDims.naturalHeight;
        queueMicrotask(() => this.onload?.());
      }
    };
    globalThis.FileReader = class MockFileReader {
      readAsDataURL() {
        this.result = "data:image/png;base64,iVBORw0KGgo=";
        queueMicrotask(() => this.onload?.());
      }
    };
    globalThis.getComputedStyle = () => ({
      getPropertyValue: () => "rgb(20, 18, 17)",
    });
    doc.createElement = (tag) => {
      if (tag === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            fillStyle: "",
            fillRect() {},
            drawImage() {},
          }),
          toDataURL: () => "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        };
      }
      return prevCreateElement(tag);
    };

    // 1. Small PNG passthrough preserves original natural dimensions
    nextDims = { naturalWidth: 800, naturalHeight: 600 };
    const pngFile = { type: "image/png", size: 120_000, name: "plex.png" };
    const pngResult = await compressImageFile(pngFile);
    assert.equal(pngResult.mimeType, "image/png");
    assert.equal(pngResult.width, 800);
    assert.equal(pngResult.height, 600);

    // 2. Oversized JPEG resizes via canvas and returns scaled canvas dimensions
    nextDims = { naturalWidth: 2560, naturalHeight: 1440 };
    const jpgFile = { type: "image/jpeg", size: 1_500_000, name: "tv.jpg" };
    const jpgResult = await compressImageFile(jpgFile);
    assert.equal(jpgResult.mimeType, "image/jpeg");
    assert.equal(jpgResult.width, 1280);
    assert.equal(jpgResult.height, 720);
    assert.equal(revoked, 2, "Object URLs must be revoked in finally");
  } finally {
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
    globalThis.Image = prevImage;
    globalThis.FileReader = prevFileReader;
    globalThis.getComputedStyle = prevGetComputedStyle;
    doc.createElement = prevCreateElement;
  }
});

test("Chat.tsx sets decoding, lazy loading, and dimensions on composer preview and message bubble images", () => {
  const src = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf-8");

  // PendingImage, RetryPayload, and ChatMessage carry dimensions
  assert.match(src, /interface PendingImage \{[\s\S]*?width\?: number;[\s\S]*?height\?: number;/);
  assert.match(
    src,
    /interface RetryPayload \{[\s\S]*?imageWidth\?: number;[\s\S]*?imageHeight\?: number;/,
  );
  assert.match(
    src,
    /interface ChatMessage \{[\s\S]*?imageWidth\?: number;[\s\S]*?imageHeight\?: number;/,
  );

  // Composer preview thumbnail (44x44)
  assert.match(
    src,
    /<img\s+src=\{image\.previewUrl\}[\s\S]*?width=\{44\}[\s\S]*?height=\{44\}[\s\S]*?decoding="async"/,
    "Composer preview <img> must set width={44}, height={44}, and decoding='async'",
  );

  // Message bubble screenshot
  assert.match(
    src,
    /<img\s+src=\{message\.imagePreviewUrl\}[\s\S]*?loading="lazy"[\s\S]*?decoding="async"[\s\S]*?width=\{message\.imageWidth\}[\s\S]*?height=\{message\.imageHeight\}[\s\S]*?h-auto w-auto/,
    "Message bubble <img> must set loading='lazy', decoding='async', width/height, and h-auto w-auto",
  );
});
