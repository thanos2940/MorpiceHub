import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import React from "react";
import { createServer } from "vite";

// ---------------------------------------------------------------------------
// Minimal React 18 hook test harness (zero external dependencies)
// ---------------------------------------------------------------------------
const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function renderHook(hookFn) {
  const states = [];
  const effects = [];
  let cursor = 0;
  let result;
  let pendingRerender = false;
  let unmounted = false;

  const scheduleRerender = () => {
    if (unmounted || pendingRerender) return;
    pendingRerender = true;
    queueMicrotask(() => {
      pendingRerender = false;
      if (!unmounted) render();
    });
  };

  const dispatcher = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const value = typeof next === "function" ? next(states[idx]) : next;
        if (!Object.is(value, states[idx])) {
          states[idx] = value;
          scheduleRerender();
        }
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = { current: initial };
      }
      return states[idx];
    },
    useCallback(fn, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { fn, deps };
      }
      return states[idx].fn;
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { value: factory(), deps };
      }
      return states[idx].value;
    },
    useContext(ctx) {
      return ctx._currentValue;
    },
    useEffect(create, deps) {
      const idx = cursor++;
      effects.push({ idx, create, deps });
    },
  };

  const effectSlots = new Map();

  function render() {
    cursor = 0;
    effects.length = 0;
    const prevDispatcher = ReactInternals.ReactCurrentDispatcher.current;
    ReactInternals.ReactCurrentDispatcher.current = dispatcher;
    try {
      result = hookFn();
    } finally {
      ReactInternals.ReactCurrentDispatcher.current = prevDispatcher;
    }

    for (const eff of effects) {
      const prev = effectSlots.get(eff.idx);
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        if (typeof prev?.cleanup === "function") prev.cleanup();
        const cleanup = eff.create();
        effectSlots.set(eff.idx, { deps: eff.deps, cleanup });
      }
    }
  }

  render();

  return {
    get current() {
      return result;
    },
    rerender() {
      render();
    },
    unmount() {
      unmounted = true;
      for (const slot of effectSlots.values()) {
        if (typeof slot.cleanup === "function") slot.cleanup();
      }
      effectSlots.clear();
    },
  };
}

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => queueMicrotask(resolve));
  }
};

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDownload(overrides = {}) {
  return {
    hash: "abc123",
    name: "Dune.Part.Two.2024.1080p.WEB-DL-GROUP",
    clean_title: "Dune: Part Two (2024)",
    progress: 42,
    download_speed: 0,
    download_speed_human: "0 B/s",
    upload_speed: 0,
    upload_speed_human: "0 B/s",
    eta: null,
    eta_human: "unknown",
    state: "stalled",
    raw_state: "stalledDL",
    size: 1024,
    size_human: "1 GB",
    downloaded: 430,
    downloaded_human: "430 MB",
    seeds: 0,
    peers: 0,
    media_type: "movie",
    stuck: true,
    queue_id: 77,
    item_id: 12,
    episode_ids: [101, 102],
    ...overrides,
  };
}

let viteServer;
let helpers;
let hookMod;
let useDownloadRemediation;
let api;
let ApiError;
let NetworkError;
let RequestTimeoutError;
let i18n;

const originalFetch = globalThis.fetch;

before(async () => {
  globalThis.window = globalThis;
  globalThis.document = { documentElement: { lang: "en" } };
  viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  const i18nMod = await viteServer.ssrLoadModule("/src/i18n.ts");
  i18n = i18nMod.default;
  await i18n.changeLanguage("en");
  helpers = await viteServer.ssrLoadModule("/src/utils/downloadRemediation.ts");
  hookMod = await viteServer.ssrLoadModule("/src/hooks/useDownloadRemediation.ts");
  const apiMod = await viteServer.ssrLoadModule("/src/api.ts");
  useDownloadRemediation = hookMod.useDownloadRemediation;
  api = apiMod.api;
  ApiError = apiMod.ApiError;
  NetworkError = apiMod.NetworkError;
  RequestTimeoutError = apiMod.RequestTimeoutError;
});

after(async () => {
  globalThis.fetch = originalFetch;
  await viteServer?.close();
});

beforeEach(() => {
  globalThis.fetch = originalFetch;
});

describe("downloadRemediation pure helpers", () => {
  it("formats item and action keys with hash fallback to name", () => {
    const withHash = makeDownload({ hash: "deadbeef", name: "Release.Name" });
    const withoutHash = makeDownload({ hash: "", name: "Release.Name" });

    assert.equal(helpers.getDownloadItemKey(withHash), "deadbeef");
    assert.equal(helpers.getDownloadItemKey(withoutHash), "Release.Name");
    assert.equal(
      helpers.getDownloadActionKey(withHash, "blocklist_and_research"),
      "deadbeef:blocklist_and_research",
    );
    assert.equal(
      helpers.getDownloadActionKey(withoutHash, "resume_torrent"),
      "Release.Name:resume_torrent",
    );
  });

  it("evaluates canBlocklistDownload and canResumeDownload consistently", () => {
    assert.equal(helpers.canBlocklistDownload({ queue_id: 1, media_type: undefined }), true);
    assert.equal(helpers.canBlocklistDownload({ queue_id: null, media_type: "movie" }), true);
    assert.equal(helpers.canBlocklistDownload({ queue_id: null, media_type: "show" }), true);
    assert.equal(helpers.canBlocklistDownload({ queue_id: null, media_type: "other" }), false);
    assert.equal(helpers.canBlocklistDownload({ queue_id: undefined, media_type: undefined }), false);

    assert.equal(helpers.canResumeDownload({ hash: "h1", state: "paused", stuck: false }), true);
    assert.equal(helpers.canResumeDownload({ hash: "h1", state: "stalled", stuck: false }), true);
    assert.equal(helpers.canResumeDownload({ hash: "h1", state: "downloading", stuck: true }), true);
    assert.equal(helpers.canResumeDownload({ hash: "h1", state: "downloading", stuck: false }), false);
    assert.equal(helpers.canResumeDownload({ hash: "", state: "paused", stuck: true }), false);
  });

  it("builds the exact 8-field DownloadRemediatePayload including queue_ids", () => {
    const item = makeDownload({ queue_ids: [77, 78, 79] });
    const payload = helpers.buildDownloadRemediatePayload(item, "blocklist_and_research");
    assert.deepEqual(Object.keys(payload).sort(), [
      "action",
      "episode_ids",
      "item_id",
      "media_type",
      "queue_id",
      "queue_ids",
      "title",
      "torrent_hash",
    ]);
    assert.deepEqual(payload, {
      action: "blocklist_and_research",
      queue_id: 77,
      queue_ids: [77, 78, 79],
      item_id: 12,
      episode_ids: [101, 102],
      torrent_hash: "abc123",
      media_type: "movie",
      title: "Dune: Part Two (2024)",
    });

    const minimal = makeDownload({
      hash: "",
      queue_id: undefined,
      queue_ids: undefined,
      item_id: undefined,
      episode_ids: undefined,
      media_type: undefined,
    });
    assert.deepEqual(helpers.buildDownloadRemediatePayload(minimal, "resume_torrent"), {
      action: "resume_torrent",
      queue_id: null,
      queue_ids: null,
      item_id: null,
      episode_ids: null,
      torrent_hash: null,
      media_type: null,
      title: "Dune: Part Two (2024)",
    });
  });

  it("retires resolveRemediationErrorDetail so callers cannot bypass resolveAdminError", () => {
    assert.equal("resolveRemediationErrorDetail" in helpers, false);
    assert.equal("resolveRemediationErrorDetail" in hookMod, false);
  });
});

describe("useDownloadRemediation hook", () => {
  it("tracks per-item busy state, sends 8-field payload with queue_ids, shows success toast, and refreshes", async () => {
    const itemA = makeDownload({
      hash: "hash-a",
      clean_title: "Dune: Part Two (2024)",
      queue_ids: [77, 78],
    });
    const itemB = makeDownload({ hash: "hash-b", clean_title: "Severance - S02E01" });

    const deferred = createDeferred();
    const sentPayloads = [];
    const originalRemediate = api.remediateDownload;
    api.remediateDownload = (payload) => {
      sentPayloads.push(payload);
      return deferred.promise;
    };

    const toasts = [];
    let refreshCount = 0;

    const hook = renderHook(() =>
      useDownloadRemediation({
        onToast: (toast) => toasts.push(toast),
        onRefresh: async () => {
          refreshCount += 1;
        },
      }),
    );

    try {
      const pending = hook.current.remediate(itemA, "blocklist_and_research");
      await flushMicrotasks();

      assert.equal(hook.current.isActionBusy(itemA, "blocklist_and_research"), true);
      assert.equal(hook.current.isActionBusy(itemA, "resume_torrent"), false);
      assert.equal(hook.current.isItemBusy(itemA), true);
      assert.equal(hook.current.isItemBusy(itemB), false);
      assert.equal(toasts[0], null);

      deferred.resolve({ ok: true, action: "blocklist_and_research", searched: true });
      await pending;
      await flushMicrotasks();

      assert.equal(sentPayloads.length, 1);
      assert.deepEqual(sentPayloads[0], {
        action: "blocklist_and_research",
        queue_id: 77,
        queue_ids: [77, 78],
        item_id: 12,
        episode_ids: [101, 102],
        torrent_hash: "hash-a",
        media_type: "movie",
        title: "Dune: Part Two (2024)",
      });

      assert.equal(refreshCount, 1);
      assert.equal(hook.current.isActionBusy(itemA, "blocklist_and_research"), false);
      assert.equal(hook.current.isItemBusy(itemA), false);

      const successToast = toasts.at(-1);
      assert.equal(successToast.type, "success");
      assert.equal(successToast.title, i18n.t("admin.ops.blocklistSuccessTitle"));
      assert.equal(successToast.message, "Dune: Part Two (2024)");
    } finally {
      api.remediateDownload = originalRemediate;
      hook.unmount();
    }
  });

  it("emits localized warning toast in EN and EL when blocklist_and_research returns searched: false", async () => {
    const item = makeDownload({
      hash: "hash-pack",
      media_type: "show",
      clean_title: "Severance - Season 2",
      queue_id: 501,
      queue_ids: [501, 502, 503],
      item_id: 88,
      episode_ids: [901, 902, 903],
    });
    const originalRemediate = api.remediateDownload;
    api.remediateDownload = async () => ({
      ok: true,
      action: "blocklist_and_research",
      deleted: true,
      searched: false,
      queue_id: 501,
      queue_ids: [501, 502, 503],
    });

    const toasts = [];
    let refreshCount = 0;
    const hook = renderHook(() =>
      useDownloadRemediation({
        onToast: (toast) => toasts.push(toast),
        onRefresh: async () => {
          refreshCount += 1;
        },
      }),
    );

    try {
      await i18n.changeLanguage("en");
      hook.rerender();
      const okEn = await hook.current.remediate(item, "blocklist_and_research");
      await flushMicrotasks();

      assert.equal(okEn, true);
      assert.equal(refreshCount, 1);
      const enToast = toasts.at(-1);
      assert.equal(enToast.type, "warning");
      assert.equal(enToast.title, i18n.t("admin.ops.blocklistPartialTitle"));
      assert.notEqual(enToast.title, i18n.t("admin.ops.blocklistSuccessTitle"));
      assert.equal(
        enToast.message,
        i18n.t("admin.ops.blocklistPartialMessage", { title: "Severance - Season 2" }),
      );
      assert.match(enToast.message, /Severance - Season 2/);
      assert.match(enToast.message, /did not start/i);

      await i18n.changeLanguage("el");
      hook.rerender();
      const okEl = await hook.current.remediate(item, "blocklist_and_research");
      await flushMicrotasks();

      assert.equal(okEl, true);
      assert.equal(refreshCount, 2);
      const elToast = toasts.at(-1);
      assert.equal(elToast.type, "warning");
      assert.equal(elToast.title, i18n.t("admin.ops.blocklistPartialTitle"));
      assert.notEqual(elToast.title, i18n.t("admin.ops.blocklistSuccessTitle"));
      assert.match(elToast.title, /[\u0370-\u03FF]/);
      assert.equal(
        elToast.message,
        i18n.t("admin.ops.blocklistPartialMessage", { title: "Severance - Season 2" }),
      );
      assert.match(elToast.message, /Severance - Season 2/);
      assert.match(elToast.message, /[\u0370-\u03FF]/);
    } finally {
      api.remediateDownload = originalRemediate;
      hook.unmount();
      await i18n.changeLanguage("en");
    }
  });

  it("emits standardized error toast with cleanTitle in message and structured diagnostic", async () => {
    const item = makeDownload({ hash: "hash-err", clean_title: "Andor - S01E01" });
    const originalRemediate = api.remediateDownload;
    api.remediateDownload = async () => {
      throw new ApiError(502, "qBittorrent unreachable");
    };

    const toasts = [];
    let refreshCount = 0;

    const hook = renderHook(() =>
      useDownloadRemediation({
        onToast: (toast) => toasts.push(toast),
        onRefresh: () => {
          refreshCount += 1;
        },
      }),
    );

    try {
      await hook.current.remediate(item, "resume_torrent");
      await flushMicrotasks();

      assert.equal(refreshCount, 0);
      assert.equal(hook.current.isItemBusy(item), false);

      const errToast = toasts.at(-1);
      assert.equal(errToast.type, "error");
      assert.equal(errToast.title, i18n.t("admin.ops.remediateFailedTitle"));
      assert.equal(errToast.message, "Andor - S01E01");
      assert.deepEqual(errToast.diagnostic, {
        code: 502,
        detail: "qBittorrent unreachable",
      });
    } finally {
      api.remediateDownload = originalRemediate;
      hook.unmount();
    }
  });

  it("localizes Greek remediation errors for onError and toast diagnostics, including NetworkError and RequestTimeoutError", async () => {
    const item = makeDownload({ hash: "hash-el", clean_title: "Dune: Part Two (2024)" });
    const originalRemediate = api.remediateDownload;
    await i18n.changeLanguage("el");

    const toasts = [];
    const inlineErrors = [];
    const hook = renderHook(() =>
      useDownloadRemediation({
        onToast: (toast) => toasts.push(toast),
      }),
    );

    try {
      // 1. Unmapped ApiError with onError passes Greek fallback instead of raw English detail
      api.remediateDownload = async () => {
        throw new ApiError(503, "Radarr upstream unavailable", "some_unmapped_code");
      };
      const ok1 = await hook.current.remediate(item, "blocklist_and_research", {
        onError: (msg) => inlineErrors.push(msg),
      });
      await flushMicrotasks();
      assert.equal(ok1, false);
      assert.equal(inlineErrors.at(-1), i18n.t("common.error"));
      assert.match(inlineErrors.at(-1), /[\u0370-\u03FF]/);
      assert.notEqual(inlineErrors.at(-1), "Radarr upstream unavailable");

      // 2. Mapped ApiError with onError passes Greek admin.errors.<errorCode>
      api.remediateDownload = async () => {
        throw new ApiError(503, "qBittorrent is not configured.", "qbittorrent_not_configured");
      };
      await hook.current.remediate(item, "blocklist_and_research", {
        onError: (msg) => inlineErrors.push(msg),
      });
      await flushMicrotasks();
      assert.equal(inlineErrors.at(-1), i18n.t("admin.errors.qbittorrent_not_configured"));
      assert.match(inlineErrors.at(-1), /[\u0370-\u03FF]/);

      // 3. Plain Error with onError passes Greek fallback instead of raw English message
      api.remediateDownload = async () => {
        throw new Error("Raw English failure");
      };
      await hook.current.remediate(item, "blocklist_and_research", {
        onError: (msg) => inlineErrors.push(msg),
      });
      await flushMicrotasks();
      assert.equal(inlineErrors.at(-1), i18n.t("common.error"));
      assert.notEqual(inlineErrors.at(-1), "Raw English failure");

      // 4. NetworkError with onError localizes to Greek common.offline
      api.remediateDownload = async () => {
        throw new NetworkError();
      };
      await hook.current.remediate(item, "blocklist_and_research", {
        onError: (msg) => inlineErrors.push(msg),
      });
      await flushMicrotasks();
      assert.equal(inlineErrors.at(-1), i18n.t("common.offline"));
      assert.match(inlineErrors.at(-1), /[\u0370-\u03FF]/);

      // 5. NetworkError without onError sets toast message to Greek common.offline
      await hook.current.remediate(item, "resume_torrent");
      await flushMicrotasks();
      const netToast = toasts.at(-1);
      assert.equal(netToast.type, "error");
      assert.equal(netToast.title, i18n.t("admin.ops.remediateFailedTitle"));
      assert.equal(netToast.message, i18n.t("common.offline"));
      assert.equal(netToast.diagnostic, undefined);

      // 6. RequestTimeoutError without onError sets toast message to Greek common.requestTimeout
      api.remediateDownload = async () => {
        throw new RequestTimeoutError();
      };
      await hook.current.remediate(item, "resume_torrent");
      await flushMicrotasks();
      const timeoutToast = toasts.at(-1);
      assert.equal(timeoutToast.type, "error");
      assert.equal(timeoutToast.message, i18n.t("common.requestTimeout"));
      assert.equal(timeoutToast.diagnostic, undefined);

      // 7. Unmapped ApiError without onError keeps raw detail inside toast diagnostic
      api.remediateDownload = async () => {
        throw new ApiError(502, "Upstream 502 Bad Gateway", "upstream_unavailable");
      };
      await hook.current.remediate(item, "resume_torrent");
      await flushMicrotasks();
      const apiToast = toasts.at(-1);
      assert.equal(apiToast.type, "error");
      assert.equal(apiToast.title, i18n.t("admin.ops.remediateFailedTitle"));
      assert.equal(
        apiToast.message,
        `Dune: Part Two (2024): ${i18n.t("admin.errors.upstream_unavailable")}`,
      );
      assert.deepEqual(apiToast.diagnostic, {
        code: "upstream_unavailable",
        detail: "Upstream 502 Bad Gateway",
      });
    } finally {
      api.remediateDownload = originalRemediate;
      hook.unmount();
      await i18n.changeLanguage("en");
    }
  });
});

describe("download remediation deduplication guards", () => {
  const srcRoot = path.resolve(process.cwd(), "src");

  function listFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...listFiles(full));
      else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
    }
    return out;
  }

  it("ensures only useDownloadRemediation.ts calls api.remediateDownload", () => {
    const callers = listFiles(srcRoot)
      .filter((file) => fs.readFileSync(file, "utf8").includes("api.remediateDownload"))
      .map((file) => path.relative(srcRoot, file).replace(/\\/g, "/"));

    assert.deepEqual(callers, ["hooks/useDownloadRemediation.ts"]);
  });

  it("ensures Admin.tsx and DownloadsTab.tsx contain no inline eligibility or action key logic", () => {
    for (const rel of ["pages/Admin.tsx", "pages/admin/DownloadsTab.tsx"]) {
      const content = fs.readFileSync(path.join(srcRoot, rel), "utf8");
      assert.doesNotMatch(content, /\bconst\s+canBlocklist\b/, `${rel} should not define inline canBlocklist`);
      assert.doesNotMatch(content, /\bconst\s+canResume\b/, `${rel} should not define inline canResume`);
      assert.doesNotMatch(
        content,
        /\$\{[^}]+\}:(?:blocklist_and_research|resume_torrent|\$\{action\})/,
        `${rel} should not construct inline remediation action keys`,
      );
    }
  });
});
