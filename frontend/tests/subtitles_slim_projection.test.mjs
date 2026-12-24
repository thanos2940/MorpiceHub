import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}
if (!globalThis.window) {
  globalThis.window = {
    location: { pathname: "/", origin: "http://localhost" },
    addEventListener() {},
    removeEventListener() {},
  };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const apiMod = await server.ssrLoadModule("./src/api.ts");
const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
const subtitlesMod = await server.ssrLoadModule("./src/pages/Subtitles.tsx");

test.after(() => server.close());

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("api.mySubtitles({ readOnly: true }) hits /api/subtitles/me?read_only=true, caches under LIVE, and invalidates on subtitle mutations", async () => {
  const prevFetch = globalThis.fetch;
  apiMod.clearApiCache();
  const seenUrls = [];

  globalThis.fetch = async (url, init) => {
    const urlStr = String(url);
    seenUrls.push({ url: urlStr, method: init?.method ?? "GET" });
    if (urlStr.endsWith("/api/subtitles/me?read_only=true")) {
      return jsonResponse({ configured: true, language: "el", requests: [] });
    }
    if (urlStr.endsWith("/api/subtitles/me")) {
      return jsonResponse({ configured: true, language: "el", requests: [] });
    }
    if (urlStr.endsWith("/api/subtitles/request")) {
      return jsonResponse({ ok: true, duplicate: false, message: "ok", request: { id: 1 } });
    }
    if (urlStr.endsWith("/api/subtitles/42/cancel")) {
      return jsonResponse({ ok: true, request: { id: 42 } });
    }
    if (urlStr.endsWith("/api/subtitles/42/escalate")) {
      return jsonResponse({ ok: true, delivered: true, escalation_id: 9, message: "sent" });
    }
    if (urlStr.endsWith("/api/subtitles/42")) {
      return jsonResponse({
        request: {
          id: 42,
          title: "Lost",
          media_type: "show",
          logs: ["line 1", "line 2"],
          episodes: [],
        },
      });
    }
    throw new Error(`Unexpected URL: ${urlStr}`);
  };

  try {
    // 1. Read-only fetch populates /subtitles/me?read_only=true cache
    await apiMod.api.mySubtitles({ readOnly: true });
    assert.ok(
      seenUrls.some((c) => c.url.endsWith("/api/subtitles/me?read_only=true")),
      "readOnly: true must request /api/subtitles/me?read_only=true",
    );
    assert.ok(
      apiMod.peekApiCache("/subtitles/me?read_only=true"),
      "/subtitles/me?read_only=true must be cached under LIVE policy",
    );

    // 2. Second call within LIVE TTL is served from cache
    const countBefore = seenUrls.length;
    await apiMod.api.mySubtitles({ readOnly: true });
    assert.equal(seenUrls.length, countBefore, "Second readOnly call within TTL should hit cache");

    // 3. Subtitle mutations invalidate both /subtitles/me and /subtitles/me?read_only=true
    for (const mutate of [
      () => apiMod.api.requestSubtitles({ media_type: "movie", title: "Dune", tmdb_id: 1 }),
      () => apiMod.api.cancelSubtitles(42),
      () => apiMod.api.escalateSubtitleRequest(42, "help"),
    ]) {
      apiMod.setApiCache("/subtitles/me", { configured: true, language: "el", requests: [] });
      apiMod.setApiCache("/subtitles/me?read_only=true", { configured: true, language: "el", requests: [] });
      await mutate();
      assert.equal(apiMod.peekApiCache("/subtitles/me"), undefined);
      assert.equal(apiMod.peekApiCache("/subtitles/me?read_only=true"), undefined);
    }

    // 4. api.subtitleRequest(42) calls GET /api/subtitles/42
    const detail = await apiMod.api.subtitleRequest(42);
    assert.equal(detail.request.id, 42);
    assert.deepEqual(detail.request.logs, ["line 1", "line 2"]);
    assert.ok(seenUrls.some((c) => c.url.endsWith("/api/subtitles/42") && c.method === "GET"));
  } finally {
    globalThis.fetch = prevFetch;
    apiMod.clearApiCache();
  }
});

test("Requests.tsx uses /subtitles/me?read_only=true and buildSubtitleIndex/matchSubtitleStatusForCard match identically on shallow vs full payloads", () => {
  const requestsSrc = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/Requests.tsx"), "utf8");
  assert.match(requestsSrc, /peekApiCache<[\s\S]*?>\("\/subtitles\/me\?read_only=true"\)/);
  assert.match(requestsSrc, /subscribeApiCache<[\s\S]*?>\("\/subtitles\/me\?read_only=true"/);
  assert.match(
    requestsSrc,
    /api\.mySubtitles\(\s*force \|\| signal \? \{ force, signal, readOnly: true \} : \{ readOnly: true \}/,
  );

  const shallowSubs = [
    {
      id: 1,
      batch_id: null,
      media_type: "movie",
      title: "Arrival",
      year: 2016,
      season: null,
      seasons: [],
      whole_show: false,
      status: "completed",
      unseen: true,
    },
    {
      id: 2,
      batch_id: "b-1",
      media_type: "show",
      title: "Dark",
      year: 2017,
      season: null,
      seasons: [1, 2],
      whole_show: true,
      status: "in_progress",
      unseen: false,
    },
    {
      id: 3,
      batch_id: null,
      media_type: "show",
      title: "Severance",
      year: 2022,
      season: 2,
      seasons: [2],
      whole_show: false,
      status: "translating",
      unseen: false,
    },
  ];

  const fullSubs = shallowSubs.map((s) => ({
    ...s,
    episodes: [{ season: s.season, episode: 1, state: s.status }],
    logs: ["log line 1"],
    total: 1,
    done: s.status === "completed" ? 1 : 0,
  }));

  const shallowIdx = requestsMod.buildSubtitleIndex(shallowSubs);
  const fullIdx = requestsMod.buildSubtitleIndex(fullSubs);

  const cards = [
    { id: "c1", media_type: "movie", title: "Arrival", year: 2016, status: "completed" },
    { id: "c2", media_type: "show", title: "Dark", year: 2017, season: 1, status: "completed" },
    { id: "c3", media_type: "show", title: "Severance", year: 2022, season: 1, status: "completed" },
    { id: "c4", media_type: "show", title: "Severance", year: 2022, season: 2, status: "completed" },
  ];

  for (const card of cards) {
    assert.equal(
      requestsMod.matchSubtitleStatusForCard(card, shallowIdx),
      requestsMod.matchSubtitleStatusForCard(card, fullIdx),
      `Card ${card.title} S${card.season ?? "-"} must match identically on shallow vs full subtitle data`,
    );
  }
  assert.equal(requestsMod.matchSubtitleStatusForCard(cards[0], shallowIdx), "available");
  assert.equal(requestsMod.matchSubtitleStatusForCard(cards[1], shallowIdx), "in_progress");
  assert.equal(requestsMod.matchSubtitleStatusForCard(cards[2], shallowIdx), null);
  assert.equal(requestsMod.matchSubtitleStatusForCard(cards[3], shallowIdx), "in_progress");
});

test("Subtitles.tsx RequestCard helpers render season_counts and movie queue_position identically to full episode payloads", () => {
  const fullWholeShow = {
    whole_show: true,
    season_counts: undefined,
    episodes: [
      { season: 1, episode: 1, state: "completed" },
      { season: 1, episode: 2, state: "translating" },
      { season: 2, episode: 1, state: "available" },
      { season: 2, episode: 2, state: "complete" },
    ],
  };
  const slimWholeShow = {
    whole_show: true,
    season_counts: [
      { season: 1, done: 1, total: 2 },
      { season: 2, done: 2, total: 2 },
    ],
    episodes: [],
  };

  assert.deepEqual(
    subtitlesMod.resolvePerSeasonCounts(slimWholeShow),
    subtitlesMod.resolvePerSeasonCounts(fullWholeShow),
  );
  assert.deepEqual(subtitlesMod.resolvePerSeasonCounts(slimWholeShow), [
    [1, { done: 1, total: 2 }],
    [2, { done: 2, total: 2 }],
  ]);

  const fullMovie = {
    media_type: "movie",
    queue_position: undefined,
    episodes: [{ season: null, episode: null, state: "queued", queue_position: 5 }],
  };
  const slimMovie = {
    media_type: "movie",
    queue_position: 5,
    episodes: [],
  };
  assert.equal(
    subtitlesMod.resolveMovieQueuePosition(slimMovie),
    subtitlesMod.resolveMovieQueuePosition(fullMovie),
  );
  assert.equal(subtitlesMod.resolveMovieQueuePosition(slimMovie), 5);
});

test("Subtitles.tsx askAi and large single-season retryFailedRequest fetch GET /api/subtitles/{id} on demand", async () => {
  // 1. askAi fetches detail when logs are empty
  let fetchedIds = [];
  const slimReq = {
    id: 77,
    title: "Lost",
    media_type: "show",
    whole_show: false,
    season: 1,
    total: 24,
    status: "partial",
    stage: "partial",
    error: "whisper_timeout",
    logs: [],
    episodes: [],
  };

  const resolved = await subtitlesMod.resolveAskAiRequest(slimReq, async (id) => {
    fetchedIds.push(id);
    return { request: { ...slimReq, logs: ["log-a", "log-b"] } };
  });
  assert.deepEqual(fetchedIds, [77]);
  assert.deepEqual(resolved.logs, ["log-a", "log-b"]);

  // 2. askAi skips fetch when logs are already present
  fetchedIds = [];
  const withLogs = { ...slimReq, logs: ["existing-log"] };
  const resolvedExisting = await subtitlesMod.resolveAskAiRequest(withLogs, async (id) => {
    fetchedIds.push(id);
    return { request: withLogs };
  });
  assert.deepEqual(fetchedIds, []);
  assert.deepEqual(resolvedExisting.logs, ["existing-log"]);

  // 3. askAi falls back gracefully if detail fetch throws
  const fallback = await subtitlesMod.resolveAskAiRequest(slimReq, async () => {
    throw new Error("network error");
  });
  assert.equal(fallback.id, 77);
  assert.deepEqual(fallback.logs, []);

  // 4. retryFailedRequest fetches detail for >16-episode single-season requests with empty episodes
  fetchedIds = [];
  const retryEps = await subtitlesMod.resolveRetryEpisodeNumbers(slimReq, async (id) => {
    fetchedIds.push(id);
    return {
      request: {
        ...slimReq,
        episodes: [
          { season: 1, episode: 1, state: "completed" },
          { season: 1, episode: 2, state: "failed" },
          { season: 1, episode: 5, state: "unavailable" },
        ],
      },
    };
  });
  assert.deepEqual(fetchedIds, [77]);
  assert.deepEqual(retryEps, [2, 5]);

  // 5. retryFailedRequest does not fetch for whole-show batches or small seasons with inline episodes
  fetchedIds = [];
  const wholeShowRetry = await subtitlesMod.resolveRetryEpisodeNumbers(
    { ...slimReq, whole_show: true },
    async (id) => {
      fetchedIds.push(id);
      return { request: slimReq };
    },
  );
  assert.equal(wholeShowRetry, null);
  assert.deepEqual(fetchedIds, []);

  const smallSeasonRetry = await subtitlesMod.resolveRetryEpisodeNumbers(
    {
      ...slimReq,
      total: 2,
      episodes: [
        { season: 1, episode: 1, state: "completed" },
        { season: 1, episode: 2, state: "errored" },
      ],
    },
    async (id) => {
      fetchedIds.push(id);
      return { request: slimReq };
    },
  );
  assert.deepEqual(smallSeasonRetry, [2]);
  assert.deepEqual(fetchedIds, []);
});
