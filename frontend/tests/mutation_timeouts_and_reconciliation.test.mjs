import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

if (!globalThis.window) {
  globalThis.window = globalThis;
}
if (!globalThis.document) {
  globalThis.document = {
    hidden: false,
    visibilityState: "visible",
    documentElement: { lang: "en" },
    addEventListener() {},
    removeEventListener() {},
  };
}

let server;
let apiMod;
let chatConfirmMod;
let adminLocMod;
let i18n;
let ConfirmationCard;

const origFetch = globalThis.fetch;
const origSetTimeout = globalThis.setTimeout;
const origClearTimeout = globalThis.clearTimeout;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function renderInLang(lang, element) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, element),
    ),
  );
}

describe("mutation timeout budgets, RequestTimeoutError, and confirmation reconciliation", () => {
  before(async () => {
    server = await createServer({
      server: { middlewareMode: true },
      appType: "custom",
      logLevel: "silent",
    });
    apiMod = await server.ssrLoadModule("./src/api.ts");
    chatConfirmMod = await server.ssrLoadModule("./src/utils/chatConfirmation.ts");
    adminLocMod = await server.ssrLoadModule("./src/utils/adminLocalization.ts");
    const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
    i18n = i18nMod.default;
    const cardMod = await server.ssrLoadModule("./src/components/ChatConfirmationCards.tsx");
    ConfirmationCard = cardMod.ConfirmationCard;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    apiMod?.clearApiCache();
  });

  after(async () => {
    await server?.close();
  });

  it("assigns explicit timeout budgets to api.confirm by kind, api.plexLibraries, and api.inviteUser while keeping 15s default", async () => {
    const scheduledTimeouts = [];
    let nextId = 1;
    globalThis.setTimeout = (fn, ms) => {
      const id = nextId++;
      scheduledTimeouts.push({ id, fn, ms });
      return id;
    };
    globalThis.clearTimeout = () => {};
    globalThis.fetch = async () => jsonResponse({ ok: true, message: "done", libraries: [], email_configured: true });

    // Confirm timeout budgets by kind
    await apiMod.api.confirm("tok-sub", undefined, "request_subtitles");
    await apiMod.api.confirm("tok-fix", undefined, "fix_subtitle_timing");
    await apiMod.api.confirm("tok-rev", undefined, "admin_revert_subtitle_timing");
    await apiMod.api.confirm("tok-inv", undefined, "admin_invite_plex_user");
    await apiMod.api.confirm("tok-def", undefined, "request_media");
    await apiMod.api.confirm("tok-none");

    // Admin onboarding wrappers
    await apiMod.api.plexLibraries({ force: true });
    await apiMod.api.inviteUser({ identifier: "friend@example.com" });

    // Fast read endpoint retains 15s DEFAULT_TIMEOUT_MS
    await apiMod.api.me();

    const observedMs = scheduledTimeouts.map((t) => t.ms);
    assert.deepEqual(observedMs, [
      130_000, // request_subtitles
      70_000, // fix_subtitle_timing
      70_000, // admin_revert_subtitle_timing
      75_000, // admin_invite_plex_user
      30_000, // default confirmation kind
      30_000, // omitted confirmation kind
      25_000, // plexLibraries
      75_000, // inviteUser
      15_000, // fast read endpoint (DEFAULT_TIMEOUT_MS)
    ]);
  });

  it("allows a simulated 20-second delay on request_subtitles confirmation and admin invite without aborting or emitting offline", async () => {
    const timers = new Map();
    let nextId = 1;
    let now = 0;

    globalThis.setTimeout = (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, fn, fireAt: now + ms });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      timers.delete(id);
    };

    const advanceTime = (ms) => {
      now += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.fireAt <= now) {
          timers.delete(id);
          entry.fn();
        }
      }
    };

    const transportEvents = [];
    const unsub = apiMod.subscribeApiTransport((ev) => transportEvents.push(ev));

    const pendingResolvers = [];
    globalThis.fetch = (_url, init) =>
      new Promise((resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
        pendingResolvers.push({ resolve, signal: init?.signal });
      });

    try {
      const subPromise = apiMod.api.confirm("tok-slow-sub", undefined, "request_subtitles");
      const invitePromise = apiMod.api.inviteUser({
        identifier: "alice@example.com",
        send_plex_invite: true,
        send_welcome_email: true,
      });

      // Advance 20 seconds — past the 15s default timeout, well within 130s / 75s budgets.
      advanceTime(20_000);

      assert.equal(pendingResolvers[0].signal.aborted, false, "subtitle confirm must not abort at 20s");
      assert.equal(pendingResolvers[1].signal.aborted, false, "inviteUser must not abort at 20s");

      pendingResolvers[0].resolve(jsonResponse({ ok: true, message: "Subtitles requested" }));
      pendingResolvers[1].resolve(
        jsonResponse({
          ok: true,
          plex_status: "invited",
          email_sent: true,
          resolved_username: "alice",
          resolved_email: "alice@example.com",
        }),
      );

      const [subRes, invRes] = await Promise.all([subPromise, invitePromise]);
      assert.equal(subRes.ok, true);
      assert.equal(invRes.ok, true);
      assert.equal(
        transportEvents.some((e) => e.type === "offline"),
        false,
        "20-second slow mutations must not trigger an offline banner",
      );
    } finally {
      unsub();
    }
  });

  it("distinguishes RequestTimeoutError (no offline event) from genuine NetworkError (emits offline)", async () => {
    const scheduled = [];
    globalThis.setTimeout = (fn, ms) => {
      const id = scheduled.length + 1;
      scheduled.push({ id, fn, ms });
      return id;
    };
    globalThis.clearTimeout = () => {};

    const events = [];
    const unsub = apiMod.subscribeApiTransport((ev) => events.push(ev));

    try {
      // 1. Timeout abort -> RequestTimeoutError, NO offline event
      globalThis.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });

      const timeoutPromise = apiMod.api.confirm("tok-to", undefined, "request_media");
      assert.equal(scheduled.length, 1);
      scheduled[0].fn();

      await assert.rejects(
        () => timeoutPromise,
        (err) => err instanceof apiMod.RequestTimeoutError && !(err instanceof apiMod.NetworkError),
      );
      assert.equal(events.filter((e) => e.type === "offline").length, 0);

      // 2. Genuine network failure -> NetworkError + offline event
      globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
      };
      await assert.rejects(() => apiMod.api.confirm("tok-net", undefined, "request_media"), apiMod.NetworkError);
      assert.equal(events.filter((e) => e.type === "offline").length, 1);
    } finally {
      unsub();
    }
  });

  it("classifies uncertain confirmation errors without masking HTTP 4xx/5xx ApiError", () => {
    assert.equal(
      chatConfirmMod.isUncertainConfirmationError(new apiMod.RequestTimeoutError(30_000)),
      true,
    );
    assert.equal(
      chatConfirmMod.isUncertainConfirmationError(new apiMod.NetworkError()),
      true,
    );
    assert.equal(
      chatConfirmMod.isUncertainConfirmationError(new apiMod.ApiError(400, "Bad request")),
      false,
    );
    assert.equal(
      chatConfirmMod.isUncertainConfirmationError(new apiMod.ApiError(500, "Internal error")),
      false,
    );
    assert.equal(
      chatConfirmMod.isUncertainConfirmationError(new apiMod.RequestAbortedError()),
      false,
    );
  });

  it("reconciles reconciling confirmation cards from persisted conversation messages", () => {
    const initialMessages = [
      {
        id: "m1",
        role: "assistant",
        content: "Ready to request subtitles.",
        tools: [],
        error: undefined,
        errorText: undefined,
        confirmations: [
          {
            token: "tok-reconcile",
            kind: "request_subtitles",
            state: "reconciling",
            outcome: "Still processing…",
          },
        ],
      },
    ];

    // Backward compatibility: when live_status is absent, stay reconciling.
    const stillPending = chatConfirmMod.reconcileConfirmationMessages(
      initialMessages,
      "tok-reconcile",
      [
        {
          confirmations: [
            {
              token: "tok-reconcile",
              kind: "request_subtitles",
              payload: {},
              state: "pending",
              outcome: null,
            },
          ],
        },
      ],
    );
    assert.equal(stillPending.reconciled, false);
    assert.equal(stillPending.persistedState, "pending");
    assert.equal(stillPending.liveStatus, null);
    assert.equal(stillPending.messages[0].confirmations[0].state, "reconciling");

    // While backend reports live_status === "running", stay reconciling.
    const stillRunning = chatConfirmMod.reconcileConfirmationMessages(
      initialMessages,
      "tok-reconcile",
      [
        {
          confirmations: [
            {
              token: "tok-reconcile",
              kind: "request_subtitles",
              payload: {},
              state: "pending",
              outcome: null,
              live_status: "running",
            },
          ],
        },
      ],
    );
    assert.equal(stillRunning.reconciled, false);
    assert.equal(stillRunning.persistedState, "pending");
    assert.equal(stillRunning.liveStatus, "running");
    assert.equal(stillRunning.messages[0].confirmations[0].state, "reconciling");

    // When backend reports live_status === "idle" (offline click or released retryable failure),
    // restore the card to pending with the localized retry notice.
    const tEn = i18n.getFixedT("en");
    const recoveredIdle = chatConfirmMod.reconcileConfirmationMessages(
      initialMessages,
      "tok-reconcile",
      [
        {
          confirmations: [
            {
              token: "tok-reconcile",
              kind: "request_subtitles",
              payload: {},
              state: "pending",
              outcome: null,
              live_status: "idle",
            },
          ],
        },
      ],
      {
        idleNotice: tEn("chat.confirm.reconcilingIdle"),
        expiredNotice: tEn("chat.confirm.reconcilingExpired"),
      },
    );
    assert.equal(recoveredIdle.reconciled, true);
    assert.equal(recoveredIdle.persistedState, "pending");
    assert.equal(recoveredIdle.liveStatus, "idle");
    assert.equal(recoveredIdle.messages[0].confirmations[0].state, "pending");
    assert.equal(recoveredIdle.messages[0].confirmations[0].outcome, undefined);
    assert.equal(recoveredIdle.messages[0].confirmations[0].reconcileExhausted, false);
    assert.equal(recoveredIdle.messages[0].errorText, tEn("chat.confirm.reconcilingIdle"));

    // When backend reports live_status === "expired", close the card as cancelled with expiry notice.
    const closedExpired = chatConfirmMod.reconcileConfirmationMessages(
      initialMessages,
      "tok-reconcile",
      [
        {
          confirmations: [
            {
              token: "tok-reconcile",
              kind: "request_subtitles",
              payload: {},
              state: "pending",
              outcome: null,
              live_status: "expired",
            },
          ],
        },
      ],
      {
        idleNotice: tEn("chat.confirm.reconcilingIdle"),
        expiredNotice: tEn("chat.confirm.reconcilingExpired"),
      },
    );
    assert.equal(closedExpired.reconciled, true);
    assert.equal(closedExpired.persistedState, "pending");
    assert.equal(closedExpired.liveStatus, "expired");
    assert.equal(closedExpired.messages[0].confirmations[0].state, "cancelled");
    assert.equal(
      closedExpired.messages[0].confirmations[0].outcome,
      tEn("chat.confirm.reconcilingExpired"),
    );
    assert.equal(closedExpired.messages[0].errorText, undefined);

    // Once backend commits resolved outcome, reconcile directly to resolved.
    const resolved = chatConfirmMod.reconcileConfirmationMessages(
      initialMessages,
      "tok-reconcile",
      [
        {
          confirmations: [
            {
              token: "tok-reconcile",
              kind: "request_subtitles",
              payload: {},
              state: "resolved",
              outcome: "Greek subtitles requested for Andor.",
            },
          ],
        },
      ],
    );
    assert.equal(resolved.reconciled, true);
    assert.equal(resolved.persistedState, "resolved");
    assert.equal(resolved.messages[0].confirmations[0].state, "resolved");
    assert.equal(
      resolved.messages[0].confirmations[0].outcome,
      "Greek subtitles requested for Andor.",
    );
  });

  it("suppresses quick-reply chips while any confirmation is pending, sending, or reconciling", () => {
    assert.equal(chatConfirmMod.hasActiveConfirmation([{ state: "pending" }]), true);
    assert.equal(chatConfirmMod.hasActiveConfirmation([{ state: "sending" }]), true);
    assert.equal(chatConfirmMod.hasActiveConfirmation([{ state: "reconciling" }]), true);
    assert.equal(chatConfirmMod.hasActiveConfirmation([{ state: "resolved" }]), false);
    assert.equal(chatConfirmMod.hasActiveConfirmation([{ state: "cancelled" }]), false);
    assert.equal(chatConfirmMod.hasActiveConfirmation([]), false);
    assert.equal(chatConfirmMod.hasActiveConfirmation(undefined), false);
  });

  it("renders poll-exhausted ConfirmationCard recovery UI with warning icon, Cancel, and Check status in EN and EL", async () => {
    const exhaustedConfirmation = {
      token: "tok-ui-exhausted",
      kind: "request_subtitles",
      state: "reconciling",
      reconcileExhausted: true,
      outcome: undefined,
    };

    for (const lang of ["en", "el"]) {
      const tLang = i18n.getFixedT(lang);
      // Verify EN & EL localization parity for all recovery keys
      for (const key of [
        "chat.confirm.reconcilingIdle",
        "chat.confirm.reconcilingExpired",
        "chat.confirm.reconcilingExhaustedTitle",
        "chat.confirm.reconcilingExhausted",
      ]) {
        const value = tLang(key);
        assert.ok(value && value !== key, `Missing ${lang} translation for ${key}`);
      }

      const html = await renderInLang(
        lang,
        React.createElement(ConfirmationCard, {
          confirmation: exhaustedConfirmation,
          username: "alex",
          onConfirm: () => {},
          onCancel: () => {},
          onCheckStatus: () => {},
        }),
      );
      assert.ok(html.includes("tile-amber"), `Expected warm warning tile in ${lang}`);
      assert.ok(!html.includes("animate-spin"), `Expected no infinite spinner in ${lang}`);
      assert.ok(html.includes(tLang("chat.confirm.reconcilingExhaustedTitle")));
      assert.ok(html.includes(tLang("chat.confirm.reconcilingExhausted")));
      assert.ok(html.includes(tLang("chat.confirm.checkStatus")));
      assert.ok(html.includes(tLang("chat.confirm.cancel")));
      assert.ok(!html.includes(tLang("chat.confirm.subtitleConfirm")));
    }
  });

  it("renders ConfirmationCard reconciling state in EN and EL without a Confirm button and localizes RequestTimeoutError in adminLocalization", async () => {
    const confirmation = {
      token: "tok-ui-reconcile",
      kind: "request_subtitles",
      state: "reconciling",
      outcome: undefined,
    };

    const enHtml = await renderInLang(
      "en",
      React.createElement(ConfirmationCard, {
        confirmation,
        username: "alex",
        onConfirm: () => {},
        onCancel: () => {},
        onCheckStatus: () => {},
      }),
    );
    assert.ok(enHtml.includes(i18n.t("chat.confirm.reconcilingTitle")));
    assert.ok(enHtml.includes(i18n.t("chat.confirm.checkStatus")));
    assert.ok(!enHtml.includes(i18n.t("chat.confirm.subtitleConfirm")));

    const elHtml = await renderInLang(
      "el",
      React.createElement(ConfirmationCard, {
        confirmation,
        username: "alex",
        onConfirm: () => {},
        onCancel: () => {},
        onCheckStatus: () => {},
      }),
    );
    assert.ok(elHtml.includes(i18n.t("chat.confirm.reconcilingTitle")));
    assert.ok(elHtml.includes(i18n.t("chat.confirm.checkStatus")));

    // Admin error localization for RequestTimeoutError
    const tEn = i18n.getFixedT("en");
    const tEl = i18n.getFixedT("el");
    assert.deepEqual(
      adminLocMod.resolveAdminError(new apiMod.RequestTimeoutError(75_000), tEn, "fallback"),
      { message: tEn("common.requestTimeout") },
    );
    assert.deepEqual(
      adminLocMod.resolveAdminError(new apiMod.RequestTimeoutError(75_000), tEl, "fallback"),
      { message: tEl("common.requestTimeout") },
    );
  });
});
