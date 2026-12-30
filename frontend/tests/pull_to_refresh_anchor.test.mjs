import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "vite";

let server;
let ptr;
before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    logLevel: "error",
  });
  ptr = await server.ssrLoadModule("./src/components/PullToRefresh.tsx");
});
after(() => server?.close());

test("the indicator hangs from the scroller, or the safe area when that is lower", () => {
  assert.equal(ptr.pullIndicatorTop(0), "calc(max(var(--safe-top), 0px) + 58px)");
  assert.equal(ptr.pullIndicatorTop(131.6), "calc(max(var(--safe-top), 132px) + 58px)");
  assert.equal(ptr.pullIndicatorTop(-20), ptr.pullIndicatorTop(0));
});

test("a pull re-measures as it starts, but not when the list is scrolled", () => {
  globalThis.window = { matchMedia: () => ({ matches: true }) };
  globalThis.document = { querySelector: () => null };
  const scroller = Object.assign(new EventTarget(), { scrollTop: 0 });
  let measured = 0;
  const detach = ptr.attachPullToRefresh({
    scroller,
    getIndicator: () => null,
    getArrow: () => null,
    onRefresh: async () => {},
    setPhase: () => {},
    onPullStart: () => (measured += 1),
  });
  const touch = () =>
    scroller.dispatchEvent(
      Object.assign(new Event("touchstart"), { touches: [{ clientX: 9, clientY: 9 }] }),
    );
  touch();
  assert.equal(measured, 1);
  scroller.scrollTop = 40;
  touch();
  assert.equal(measured, 1);
  detach();
  delete globalThis.window;
  delete globalThis.document;
});
