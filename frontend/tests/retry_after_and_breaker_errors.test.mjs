import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import React from "react";
import { createServer } from "vite";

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

if (!globalThis.window) {
  globalThis.window = globalThis;
}
globalThis.window.addEventListener ??= () => {};
globalThis.window.removeEventListener ??= () => {};
if (!globalThis.document) {
  globalThis.document = {
    documentElement: { lang: "en" },
    addEventListener() {},
    removeEventListener() {},
  };
}

let server;
let i18n;
let api;
let ApiError;
let NetworkError;
let clearApiCache;
let parseRetryAfterHeader;
let streamChat;
let resolveAdminError;
let resolvePlexLibrariesError;
let useDownloadRemediation;
let resolveRequestMutationError;
let resolveSubtitleError;
let resolveConfirmationErrorText;
let resolveConfirmationCatchError;
let usePlexSignIn;

const originalFetch = globalThis.fetch;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  const apiMod = await server.ssrLoadModule("./src/api.ts");
  const adminLocMod = await server.ssrLoadModule("./src/utils/adminLocalization.ts");
  const remediationMod = await server.ssrLoadModule("./src/hooks/useDownloadRemediation.ts");
  const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
  const subtitlesMod = await server.ssrLoadModule("./src/pages/Subtitles.tsx");
  const chatMod = await server.ssrLoadModule("./src/pages/Chat.tsx");
  const plexSignInMod = await server.ssrLoadModule("./src/hooks/usePlexSignIn.ts");

  i18n = i18nMod.default;
  api = apiMod.api;
  ApiError = apiMod.ApiError;
  NetworkError = apiMod.NetworkError;
  clearApiCache = apiMod.clearApiCache;
  parseRetryAfterHeader = apiMod.parseRetryAfterHeader;
  streamChat = apiMod.streamChat;
  resolveAdminError = adminLocMod.resolveAdminError;
  resolvePlexLibrariesError = adminLocMod.resolvePlexLibrariesError;
  useDownloadRemediation = remediationMod.useDownloadRemediation;
  resolveRequestMutationError = requestsMod.resolveRequestMutationError;
  resolveSubtitleError = subtitlesMod.resolveSubtitleError;
  resolveConfirmationErrorText = chatMod.resolveConfirmationErrorText;
  resolveConfirmationCatchError = chatMod.resolveConfirmationCatchError;
  usePlexSignIn = plexSignInMod.usePlexSignIn;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearApiCache?.();
});

after(async () => {
  globalThis.fetch = originalFetch;
  await server?.close();
});

describe("parseRetryAfterHeader", () => {
  it("parses non-negative integer delta-seconds including zero and surrounding whitespace", () => {
    assert.equal(parseRetryAfterHeader("45"), 45);
    assert.equal(parseRetryAfterHeader(" 120 "), 120);
    assert.equal(parseRetryAfterHeader("0"), 0);
  });

  it("parses HTTP-date values relative to nowMs and clamps past dates to 0", () => {
    const nowMs = Date.parse("Wed, 21 Oct 2026 07:28:00 GMT");
    assert.equal(
      parseRetryAfterHeader("Wed, 21 Oct 2026 07:28:35 GMT", nowMs),
      35,
    );
    assert.equal(
      parseRetryAfterHeader("Wed, 21 Oct 2026 07:28:01 GMT", nowMs + 250),
      1,
    );
    assert.equal(
      parseRetryAfterHeader("Wed, 21 Oct 2026 07:28:00 GMT", nowMs),
      0,
    );
    assert.equal(
      parseRetryAfterHeader("Wed, 21 Oct 2026 07:27:00 GMT", nowMs),
      0,
    );
  });

  it("returns undefined for missing, empty, negative, fractional, or malformed headers", () => {
    assert.equal(parseRetryAfterHeader(null), undefined);
    assert.equal(parseRetryAfterHeader(undefined), undefined);
    assert.equal(parseRetryAfterHeader(""), undefined);
    assert.equal(parseRetryAfterHeader("   "), undefined);
    assert.equal(parseRetryAfterHeader("-10"), undefined);
    assert.equal(parseRetryAfterHeader("+10"), undefined);
    assert.equal(parseRetryAfterHeader("12.5"), undefined);
    assert.equal(parseRetryAfterHeader("not-a-valid-header"), undefined);
  });
});

describe("ApiError Retry-After preservation in rawRequest and claimLogin", () => {
  it("preserves integer and HTTP-date Retry-After on ApiError from rawRequest", async () => {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          detail: "Radarr circuit breaker open",
          error_code: "service_temporarily_unavailable",
        }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "42",
          },
        },
      );

    await assert.rejects(
      () => api.me(),
      (err) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 503);
        assert.equal(err.errorCode, "service_temporarily_unavailable");
        assert.equal(err.retryAfterSeconds, 42);
        return true;
      },
    );

    const futureDate = new Date(Date.now() + 25_000).toUTCString();
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          detail: "Tautulli circuit breaker open",
          error_code: "service_temporarily_unavailable",
        }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": futureDate,
          },
        },
      );

    await assert.rejects(
      () => api.me(),
      (err) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.errorCode, "service_temporarily_unavailable");
        assert.ok(
          typeof err.retryAfterSeconds === "number" &&
            err.retryAfterSeconds >= 23 &&
            err.retryAfterSeconds <= 26,
          `Expected retryAfterSeconds near 25, got ${err.retryAfterSeconds}`,
        );
        return true;
      },
    );
  });

  it("omits retryAfterSeconds in rawRequest when Retry-After is missing or malformed", async () => {
    for (const headers of [
      { "Content-Type": "application/json" },
      { "Content-Type": "application/json", "Retry-After": "garbage" },
    ]) {
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            detail: "Circuit open",
            error_code: "service_temporarily_unavailable",
          }),
          { status: 503, headers },
        );

      await assert.rejects(
        () => api.me(),
        (err) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.retryAfterSeconds, undefined);
          return true;
        },
      );
    }
  });

  it("preserves Retry-After on ApiError thrown by claimLogin", async () => {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          detail: "Plex circuit breaker open",
          error_code: "service_temporarily_unavailable",
        }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "18",
          },
        },
      );

    await assert.rejects(
      () => api.claimLogin(),
      (err) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 503);
        assert.equal(err.errorCode, "service_temporarily_unavailable");
        assert.equal(err.retryAfterSeconds, 18);
        return true;
      },
    );
  });
});

describe("localized circuit breaker and upstream error resolution in EN and EL", () => {
  it("resolveAdminError and resolvePlexLibrariesError localize service_temporarily_unavailable and upstream_unavailable", async () => {
    for (const lng of ["en", "el"]) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n);
      const fallback = t("admin.loadError");

      // Positive Retry-After -> localized copy with seconds, raw detail isolated in diagnostic
      const breakerWithRetry = new ApiError(
        503,
        "Radarr circuit breaker open",
        "service_temporarily_unavailable",
        30,
      );
      const resRetry = resolveAdminError(breakerWithRetry, t, fallback);
      assert.equal(
        resRetry.message,
        t("admin.errors.service_temporarily_unavailable_retry", { seconds: 30 }),
      );
      assert.ok(resRetry.message.includes("30"));
      assert.ok(!resRetry.message.includes("{{seconds}}"));
      assert.ok(!resRetry.message.includes("NaN"));
      assert.ok(!resRetry.message.includes("Radarr circuit breaker open"));
      assert.deepEqual(resRetry.diagnostic, {
        code: "service_temporarily_unavailable",
        detail: "Radarr circuit breaker open",
      });
      if (lng === "el") {
        assert.match(resRetry.message, /[\u0370-\u03FF]/);
      }

      // Zero or missing Retry-After -> timeless localized copy
      for (const retryVal of [0, undefined, Number.NaN, -5]) {
        const breakerNoRetry = new ApiError(
          503,
          "Radarr circuit breaker open",
          "service_temporarily_unavailable",
          retryVal,
        );
        const resTimeless = resolveAdminError(breakerNoRetry, t, fallback);
        assert.equal(resTimeless.message, t("admin.errors.service_temporarily_unavailable"));
        assert.notEqual(resTimeless.message, fallback);
        assert.ok(!resTimeless.message.includes("{{seconds}}"));
        assert.ok(!resTimeless.message.includes("NaN"));
      }

      // HTTP 502 upstream_unavailable -> localized copy, raw detail isolated in diagnostic
      const upstreamErr = new ApiError(502, "Upstream 502 Bad Gateway", "upstream_unavailable");
      const resUpstream = resolveAdminError(upstreamErr, t, fallback);
      assert.equal(resUpstream.message, t("admin.errors.upstream_unavailable"));
      assert.notEqual(resUpstream.message, fallback);
      assert.deepEqual(resUpstream.diagnostic, {
        code: "upstream_unavailable",
        detail: "Upstream 502 Bad Gateway",
      });

      // resolvePlexLibrariesError resolves breaker (with and without retry_after) and upstream codes
      const plexBreakerWithRetry = resolvePlexLibrariesError(
        {
          error_code: "service_temporarily_unavailable",
          detail: "Plex breaker open",
          retry_after: 31,
        },
        t,
      );
      assert.equal(
        plexBreakerWithRetry.message,
        t("admin.errors.service_temporarily_unavailable_retry", { seconds: 31 }),
      );
      assert.ok(plexBreakerWithRetry.message.includes("31"));
      assert.deepEqual(plexBreakerWithRetry.diagnostic, {
        code: "service_temporarily_unavailable",
        detail: "Plex breaker open",
      });

      const plexBreaker = resolvePlexLibrariesError(
        { error_code: "service_temporarily_unavailable", detail: "Plex breaker open" },
        t,
      );
      assert.equal(plexBreaker.message, t("admin.errors.service_temporarily_unavailable"));
      assert.deepEqual(plexBreaker.diagnostic, {
        code: "service_temporarily_unavailable",
        detail: "Plex breaker open",
      });

      const plexUpstream = resolvePlexLibrariesError(
        { error_code: "upstream_unavailable", detail: "Plex unreachable" },
        t,
      );
      assert.equal(plexUpstream.message, t("admin.errors.upstream_unavailable"));
      assert.deepEqual(plexUpstream.diagnostic, {
        code: "upstream_unavailable",
        detail: "Plex unreachable",
      });
    }
  });

  it("useDownloadRemediation formats localized breaker cooldown and upstream_unavailable in EN and EL", async () => {
    const item = makeDownload({ hash: "hash-breaker", clean_title: "Dune: Part Two (2024)" });
    const originalRemediate = api.remediateDownload;

    for (const lng of ["en", "el"]) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n);
      const toasts = [];

      const hook = renderHook(() =>
        useDownloadRemediation({
          onToast: (toast) => toasts.push(toast),
        }),
      );

      try {
        // Breaker with positive Retry-After
        api.remediateDownload = async () => {
          throw new ApiError(503, "Radarr circuit breaker open", "service_temporarily_unavailable", 24);
        };
        await hook.current.remediate(item, "blocklist_and_research");
        await flushMicrotasks();
        assert.equal(
          toasts.at(-1).message,
          `Dune: Part Two (2024): ${t("admin.errors.service_temporarily_unavailable_retry", { seconds: 24 })}`,
        );

        // Breaker without Retry-After
        api.remediateDownload = async () => {
          throw new ApiError(503, "Radarr circuit breaker open", "service_temporarily_unavailable", 0);
        };
        await hook.current.remediate(item, "resume_torrent");
        await flushMicrotasks();
        assert.equal(
          toasts.at(-1).message,
          `Dune: Part Two (2024): ${t("admin.errors.service_temporarily_unavailable")}`,
        );

        // Upstream unavailable
        api.remediateDownload = async () => {
          throw new ApiError(502, "qBittorrent 502", "upstream_unavailable");
        };
        await hook.current.remediate(item, "resume_torrent");
        await flushMicrotasks();
        assert.equal(
          toasts.at(-1).message,
          `Dune: Part Two (2024): ${t("admin.errors.upstream_unavailable")}`,
        );
      } finally {
        api.remediateDownload = originalRemediate;
        hook.unmount();
      }
    }
  });

  it("resolveRequestMutationError and resolveSubtitleError include cooldown seconds when positive and fall back cleanly when zero or absent", async () => {
    for (const lng of ["en", "el"]) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n);

      const reqFallback = t("requests.errors.unknown");
      const reqRetry = resolveRequestMutationError(
        new ApiError(503, "Pulsarr breaker open", "service_temporarily_unavailable", 15),
        t,
        reqFallback,
      );
      assert.equal(
        reqRetry.message,
        t("requests.errors.service_temporarily_unavailable_retry", { seconds: 15 }),
      );
      assert.ok(reqRetry.message.includes("15"));
      assert.ok(!reqRetry.message.includes("{{seconds}}"));
      assert.deepEqual(reqRetry.diagnostic, { code: "service_temporarily_unavailable" });

      const reqZero = resolveRequestMutationError(
        new ApiError(503, "Pulsarr breaker open", "service_temporarily_unavailable", 0),
        t,
        reqFallback,
      );
      assert.equal(reqZero.message, t("requests.errors.service_temporarily_unavailable"));

      const subFallback = t("subtitles.lookupFailed");
      const subRetry = resolveSubtitleError(
        new ApiError(503, "Omnisub breaker open", "service_temporarily_unavailable", 27),
        t,
        subFallback,
      );
      assert.equal(
        subRetry.message,
        t("subtitles.errors.service_temporarily_unavailable_retry", { seconds: 27 }),
      );
      assert.ok(subRetry.message.includes("27"));
      assert.ok(!subRetry.message.includes("{{seconds}}"));
      assert.deepEqual(subRetry.diagnostic, { code: "service_temporarily_unavailable" });

      const subMissing = resolveSubtitleError(
        new ApiError(503, "Omnisub breaker open", "service_temporarily_unavailable"),
        t,
        subFallback,
      );
      assert.equal(subMissing.message, t("subtitles.errors.service_temporarily_unavailable"));
    }
  });

  it("localizes login.maintenance and login.serverUnavailableRetry in EN and EL", async () => {
    for (const lng of ["en", "el"]) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n);

      const maintenanceCopy = t("login.maintenance");
      const retryCopy = t("login.serverUnavailableRetry", { seconds: 32 });

      assert.ok(maintenanceCopy.length > 0);
      assert.notEqual(maintenanceCopy, t("login.serverUnavailable"));
      assert.ok(retryCopy.includes("32"));
      assert.ok(!retryCopy.includes("{{seconds}}"));
      assert.ok(!retryCopy.includes("NaN"));
      if (lng === "el") {
        assert.match(maintenanceCopy, /[\u0370-\u03FF]/);
        assert.match(retryCopy, /[\u0370-\u03FF]/);
      }
    }
  });
});

describe("usePlexSignIn maintenance and Retry-After handling", () => {
  function stubWindowForSignIn() {
    const origSetTimeout = window.setTimeout;
    const origClearTimeout = window.clearTimeout;
    const origOpen = window.open;
    const origMatchMedia = window.matchMedia;
    const origStartLogin = api.startLogin;
    const origClaimLogin = api.claimLogin;

    const scheduledTimers = [];
    let nextTimerId = 1;

    window.setTimeout = (fn, ms) => {
      const id = nextTimerId++;
      scheduledTimers.push({ id, fn, ms, cleared: false });
      return id;
    };
    window.clearTimeout = (id) => {
      const entry = scheduledTimers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    };
    window.open = () => ({ opener: window });
    window.matchMedia = () => ({ matches: false });

    return {
      scheduledTimers,
      restore() {
        window.setTimeout = origSetTimeout;
        window.clearTimeout = origClearTimeout;
        window.open = origOpen;
        window.matchMedia = origMatchMedia;
        api.startLogin = origStartLogin;
        api.claimLogin = origClaimLogin;
      },
    };
  }

  it("stops /api/auth/claim polling immediately on 503 service_in_maintenance without retrying", async () => {
    const env = stubWindowForSignIn();
    let claimCalls = 0;
    api.startLogin = async () => ({ auth_url: "https://app.plex.tv/auth#pin" });
    api.claimLogin = async () => {
      claimCalls += 1;
      throw new ApiError(503, "Plex in maintenance", "service_in_maintenance");
    };

    const hook = renderHook(() => usePlexSignIn({ refresh: async () => {} }));
    try {
      await hook.current.signIn();
      await flushMicrotasks();

      assert.equal(claimCalls, 1, "must stop after the first maintenance 503");
      assert.equal(env.scheduledTimers.length, 0, "must not schedule another claim poll");
      assert.equal(hook.current.phase, "maintenance");
      assert.equal(hook.current.retryAfterSeconds, null);
    } finally {
      hook.unmount();
      env.restore();
    }
  });

  it("stops /api/auth/claim polling immediately on 503 service_temporarily_unavailable and preserves positive Retry-After", async () => {
    const env = stubWindowForSignIn();
    let claimCalls = 0;
    api.startLogin = async () => ({ auth_url: "https://app.plex.tv/auth#pin" });
    api.claimLogin = async () => {
      claimCalls += 1;
      throw new ApiError(503, "Plex breaker open", "service_temporarily_unavailable", 45);
    };

    const hook = renderHook(() => usePlexSignIn({ refresh: async () => {} }));
    try {
      await hook.current.signIn();
      await flushMicrotasks();

      assert.equal(claimCalls, 1, "must stop after the first open-breaker 503");
      assert.equal(env.scheduledTimers.length, 0, "must not schedule another claim poll");
      assert.equal(hook.current.phase, "unavailable");
      assert.equal(hook.current.retryAfterSeconds, 45);

      // Missing or zero Retry-After still stops immediately with retryAfterSeconds === null.
      claimCalls = 0;
      api.claimLogin = async () => {
        claimCalls += 1;
        throw new ApiError(503, "Plex breaker open", "service_temporarily_unavailable", 0);
      };
      await hook.current.signIn();
      await flushMicrotasks();

      assert.equal(claimCalls, 1);
      assert.equal(env.scheduledTimers.length, 0);
      assert.equal(hook.current.phase, "unavailable");
      assert.equal(hook.current.retryAfterSeconds, null);
    } finally {
      hook.unmount();
      env.restore();
    }
  });

  it("keeps 3-attempt tolerance on generic 500 claim errors", async () => {
    const env = stubWindowForSignIn();
    let claimCalls = 0;
    api.startLogin = async () => ({ auth_url: "https://app.plex.tv/auth#pin" });
    api.claimLogin = async () => {
      claimCalls += 1;
      throw new ApiError(500, "Internal Server Error");
    };

    const hook = renderHook(() => usePlexSignIn({ refresh: async () => {} }));
    try {
      await hook.current.signIn();
      await flushMicrotasks();

      assert.equal(claimCalls, 1);
      assert.equal(hook.current.phase, "waiting");
      assert.equal(env.scheduledTimers.length, 1);

      // Attempt 2
      env.scheduledTimers[0].fn();
      await flushMicrotasks();
      assert.equal(claimCalls, 2);
      assert.equal(hook.current.phase, "waiting");
      assert.equal(env.scheduledTimers.length, 2);

      // Attempt 3 -> stops and transitions to unavailable with null retryAfterSeconds
      env.scheduledTimers[1].fn();
      await flushMicrotasks();
      assert.equal(claimCalls, 3);
      assert.equal(hook.current.phase, "unavailable");
      assert.equal(hook.current.retryAfterSeconds, null);
      assert.equal(env.scheduledTimers.length, 2);
    } finally {
      hook.unmount();
      env.restore();
    }
  });

  it("transitions to offline phase on NetworkError in startLogin and after 3 consecutive NetworkErrors during claim polling", async () => {
    const env = stubWindowForSignIn();
    let claimCalls = 0;
    const hook = renderHook(() => usePlexSignIn({ refresh: async () => {} }));
    try {
      // 1. startLogin() NetworkError transitions directly to "offline".
      api.startLogin = async () => {
        throw new NetworkError();
      };
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "offline");
      assert.equal(hook.current.retryAfterSeconds, null);

      // 2. claimLogin() tolerates transient NetworkErrors up to 3 attempts, then stops in "offline".
      api.startLogin = async () => ({ auth_url: "https://app.plex.tv/auth#pin" });
      api.claimLogin = async () => {
        claimCalls += 1;
        throw new NetworkError();
      };
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(claimCalls, 1);
      assert.equal(hook.current.phase, "waiting");
      assert.equal(env.scheduledTimers.length, 1);

      env.scheduledTimers[0].fn();
      await flushMicrotasks();
      assert.equal(claimCalls, 2);
      assert.equal(hook.current.phase, "waiting");
      assert.equal(env.scheduledTimers.length, 2);

      env.scheduledTimers[1].fn();
      await flushMicrotasks();
      assert.equal(claimCalls, 3);
      assert.equal(hook.current.phase, "offline");
      assert.equal(hook.current.retryAfterSeconds, null);
      assert.equal(env.scheduledTimers.length, 2);
    } finally {
      hook.unmount();
      env.restore();
    }
  });

  it("classifies /api/auth/pin 503 maintenance and Retry-After and resets cooldown on reset() or retry", async () => {
    const env = stubWindowForSignIn();
    const hook = renderHook(() => usePlexSignIn({ refresh: async () => {} }));
    try {
      // 1. Maintenance on /api/auth/pin
      api.startLogin = async () => {
        throw new ApiError(503, "Plex in maintenance", "service_in_maintenance");
      };
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "maintenance");
      assert.equal(hook.current.retryAfterSeconds, null);

      // 2. Open breaker with Retry-After on /api/auth/pin
      api.startLogin = async () => {
        throw new ApiError(503, "Plex breaker open", "service_temporarily_unavailable", 25);
      };
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "unavailable");
      assert.equal(hook.current.retryAfterSeconds, 25);

      // 3. reset() clears phase and retryAfterSeconds
      hook.current.reset();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "idle");
      assert.equal(hook.current.retryAfterSeconds, null);

      // 4. Subsequent signIn() clears previous retryAfterSeconds before awaiting startLogin
      api.startLogin = async () => {
        throw new ApiError(503, "Plex breaker open", "service_temporarily_unavailable", 19);
      };
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.retryAfterSeconds, 19);

      api.startLogin = async () => {
        throw new ApiError(500, "Generic failure");
      };
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "unavailable");
      assert.equal(hook.current.retryAfterSeconds, null);
    } finally {
      hook.unmount();
      env.restore();
    }
  });
});

describe("Chat maintenance messages, confirmation catch Retry-After, and streamChat Retry-After", () => {
  it("resolveConfirmationErrorText preserves maintenance and open-breaker messages over fallback error_code", async () => {
    for (const lng of ["en", "el"]) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n);

      const maintenanceMsg =
        lng === "el"
          ? "Το Radarr βρίσκεται σε προγραμματισμένη συντήρηση."
          : "Radarr is currently in scheduled maintenance.";
      assert.equal(
        resolveConfirmationErrorText(
          {
            maintenance: true,
            message: maintenanceMsg,
            error_code: "approval_action_failed",
          },
          t,
        ),
        maintenanceMsg,
      );

      const breakerMsg =
        lng === "el"
          ? "Το Radarr κάνει ένα μικρό διάλειμμα. Δοκίμασε ξανά σε 30δ."
          : "Radarr is temporarily paused. Try again in 30s.";
      assert.equal(
        resolveConfirmationErrorText(
          {
            circuit_breaker_open: true,
            retry_after: 30,
            message: breakerMsg,
            error_code: "approval_action_failed",
          },
          t,
        ),
        breakerMsg,
      );

      // Breaker without message formats retry_after with localized cooldown copy
      assert.equal(
        resolveConfirmationErrorText(
          {
            circuit_breaker_open: true,
            retry_after: 22,
            message: "",
            error_code: "approval_action_failed",
          },
          t,
        ),
        t("admin.errors.service_temporarily_unavailable_retry", { seconds: 22 }),
      );

      // Maintenance without message or retry_after falls back to localized maintenance copy
      assert.equal(
        resolveConfirmationErrorText(
          {
            maintenance: true,
            message: "",
            error_code: "approval_action_failed",
          },
          t,
        ),
        t("admin.errors.service_in_maintenance"),
      );

      // Unknown non-maintenance error_code still falls back cleanly to common.error
      assert.equal(
        resolveConfirmationErrorText(
          {
            error_code: "unknown_future_code",
            message: "Raw English error",
          },
          t,
        ),
        t("common.error"),
      );
    }
  });

  it("resolveConfirmationCatchError formats ApiError.retryAfterSeconds and resolves across error namespaces", async () => {
    for (const lng of ["en", "el"]) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n);

      // Breaker errorCode with positive Retry-After -> localized cooldown text
      const breakerRes = resolveConfirmationCatchError(
        new ApiError(503, "Radarr circuit breaker open", "service_temporarily_unavailable", 35),
        "assistant_error",
        t,
      );
      assert.deepEqual(breakerRes, {
        error: undefined,
        errorText: t("admin.errors.service_temporarily_unavailable_retry", { seconds: 35 }),
      });

      // Non-admin error namespace (requests.errors)
      const reqRes = resolveConfirmationCatchError(
        new ApiError(403, "Requests disabled", "requests_disabled"),
        "assistant_error",
        t,
      );
      assert.deepEqual(reqRes, {
        error: undefined,
        errorText: t("requests.errors.requests_disabled"),
      });

      // Positive Retry-After with no/unknown errorCode -> assistant_unavailable:<seconds>
      const cooldownRes = resolveConfirmationCatchError(
        new ApiError(503, "Overloaded", undefined, 19),
        "assistant_error",
        t,
      );
      assert.deepEqual(cooldownRes, {
        error: "assistant_unavailable:19",
        errorText: undefined,
      });

      // Non-assistant_error classifications (e.g. 401) are preserved untouched
      const unauthRes = resolveConfirmationCatchError(
        new ApiError(401, "Session expired"),
        "unauthorized",
        t,
      );
      assert.deepEqual(unauthRes, {
        error: "unauthorized",
        errorText: undefined,
      });
    }
  });

  it("streamChat parses Retry-After headers on 429 and 503 while preserving offline and 502/504 fallbacks", async () => {
    // 429 with Retry-After integer header when detail.retry_after is absent
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: "Too many requests" }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "42",
        },
      });
    let events = [];
    await streamChat({ message: "hi", onEvent: (ev) => events.push(ev) });
    assert.deepEqual(events, [{ type: "error", code: "rate_limited:42" }]);

    // 429 with HTTP-date Retry-After header when body is not JSON
    const future429Date = new Date(Date.now() + 30_000).toUTCString();
    globalThis.fetch = async () =>
      new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": future429Date },
      });
    events = [];
    await streamChat({ message: "hi", onEvent: (ev) => events.push(ev) });
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "error");
    const rateSeconds = Number(events[0].code.replace("rate_limited:", ""));
    assert.ok(
      events[0].code.startsWith("rate_limited:") && rateSeconds >= 28 && rateSeconds <= 31,
      `Expected rate_limited near 30s, got ${events[0].code}`,
    );

    // 503 with integer Retry-After header -> assistant_unavailable:<seconds>
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: "Circuit breaker open" }), {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "27",
        },
      });
    events = [];
    await streamChat({ message: "hi", onEvent: (ev) => events.push(ev) });
    assert.deepEqual(events, [{ type: "error", code: "assistant_unavailable:27" }]);

    // 503 with HTTP-date Retry-After header -> assistant_unavailable:<seconds>
    const future503Date = new Date(Date.now() + 20_000).toUTCString();
    globalThis.fetch = async () =>
      new Response("service unavailable", {
        status: 503,
        headers: { "Retry-After": future503Date },
      });
    events = [];
    await streamChat({ message: "hi", onEvent: (ev) => events.push(ev) });
    assert.equal(events.length, 1);
    const unavailSeconds = Number(events[0].code.replace("assistant_unavailable:", ""));
    assert.ok(
      events[0].code.startsWith("assistant_unavailable:") &&
        unavailSeconds >= 18 &&
        unavailSeconds <= 21,
      `Expected assistant_unavailable near 20s, got ${events[0].code}`,
    );

    // 503 with detail.retry_after and no Retry-After header -> assistant_unavailable:<seconds>
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: { retry_after: 15 } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    events = [];
    await streamChat({ message: "hi", onEvent: (ev) => events.push(ev) });
    assert.deepEqual(events, [{ type: "error", code: "assistant_unavailable:15" }]);

    // 503 with bodyError === "offline" keeps assistant_unreachable even if Retry-After is present
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "offline" }), {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "30",
        },
      });
    events = [];
    await streamChat({ message: "hi", onEvent: (ev) => events.push(ev) });
    assert.deepEqual(events, [{ type: "error", code: "assistant_unreachable" }]);

    // 503 with Retry-After: 0 or malformed header, and 502/504 -> assistant_unreachable
    for (const [status, headers] of [
      [503, { "Retry-After": "0" }],
      [503, { "Retry-After": "not-a-date" }],
      [502, { "Retry-After": "25" }],
      [504, { "Retry-After": "25" }],
    ]) {
      globalThis.fetch = async () => new Response("error", { status, headers });
      events = [];
      await streamChat({ message: "hi", onEvent: (ev) => events.push(ev) });
      assert.deepEqual(events, [{ type: "error", code: "assistant_unreachable" }]);
    }
  });
});
