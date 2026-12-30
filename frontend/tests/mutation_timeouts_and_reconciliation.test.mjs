import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
let offlineStoreMod;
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
    offlineStoreMod = await server.ssrLoadModule("./src/utils/offlineStore.ts");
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
    await apiMod.api.confirm("tok-req", undefined, "request_media");
    await apiMod.api.confirm("tok-dl", undefined, "download_media");
    await apiMod.api.confirm("tok-stuck", undefined, "admin_fix_stuck_download");
    await apiMod.api.confirm("tok-def", undefined, "contact_owner");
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
      45_000, // request_media (MULTI_HOP_MUTATION_TIMEOUT_MS)
      45_000, // download_media (MULTI_HOP_MUTATION_TIMEOUT_MS)
      45_000, // admin_fix_stuck_download (MULTI_HOP_MUTATION_TIMEOUT_MS)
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
    assert.equal(recoveredIdle.messages[0].confirmations[0].errorCode, undefined);
    assert.equal(
      recoveredIdle.messages[0].confirmations[0].errorText,
      tEn("chat.confirm.reconcilingIdle"),
    );
    assert.equal(recoveredIdle.messages[0].errorText, undefined);

    // Preserves an existing message-level error/errorText and scopes idleNotice only to the matched card.
    const multiCardWithMsgError = [
      {
        id: "m1",
        role: "assistant",
        content: "Ready to request subtitles.",
        tools: [],
        error: "assistant_error",
        errorText: "Existing stream error.",
        confirmations: [
          {
            token: "tok-reconcile",
            kind: "request_subtitles",
            state: "reconciling",
            outcome: "Still processing…",
          },
          {
            token: "tok-other",
            kind: "request_media",
            state: "pending",
            outcome: undefined,
          },
        ],
      },
    ];
    const recoveredIdleWithMsgError = chatConfirmMod.reconcileConfirmationMessages(
      multiCardWithMsgError,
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
      },
    );
    assert.equal(recoveredIdleWithMsgError.reconciled, true);
    assert.equal(recoveredIdleWithMsgError.messages[0].error, "assistant_error");
    assert.equal(recoveredIdleWithMsgError.messages[0].errorText, "Existing stream error.");
    assert.equal(
      recoveredIdleWithMsgError.messages[0].confirmations[0].errorText,
      tEn("chat.confirm.reconcilingIdle"),
    );
    assert.equal(recoveredIdleWithMsgError.messages[0].confirmations[1].errorText, undefined);

    // When idleNotice is omitted, card errorText is cleared to undefined and message errorText stays untouched.
    const recoveredIdleNoNotice = chatConfirmMod.reconcileConfirmationMessages(
      recoveredIdleWithMsgError.messages,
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
    );
    assert.equal(recoveredIdleNoNotice.reconciled, true);
    assert.equal(recoveredIdleNoNotice.messages[0].errorText, "Existing stream error.");
    assert.equal(recoveredIdleNoNotice.messages[0].confirmations[0].errorText, undefined);

    // Subsequent resolved or cancelled transitions after idle recovery leave no stale errorText.
    const resolvedAfterIdle = chatConfirmMod.reconcileConfirmationMessages(
      recoveredIdle.messages,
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
    assert.equal(resolvedAfterIdle.reconciled, true);
    assert.equal(resolvedAfterIdle.messages[0].errorText, undefined);
    assert.equal(resolvedAfterIdle.messages[0].confirmations[0].state, "resolved");
    assert.equal(resolvedAfterIdle.messages[0].confirmations[0].errorText, undefined);

    const cancelledAfterIdle = chatConfirmMod.reconcileConfirmationMessages(
      recoveredIdle.messages,
      "tok-reconcile",
      [
        {
          confirmations: [
            {
              token: "tok-reconcile",
              kind: "request_subtitles",
              payload: {},
              state: "cancelled",
              outcome: "Cancelled.",
            },
          ],
        },
      ],
    );
    assert.equal(cancelledAfterIdle.reconciled, true);
    assert.equal(cancelledAfterIdle.messages[0].errorText, undefined);
    assert.equal(cancelledAfterIdle.messages[0].confirmations[0].state, "cancelled");
    assert.equal(cancelledAfterIdle.messages[0].confirmations[0].errorText, undefined);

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
        "chat.confirm.reconcilingTitle",
        "chat.confirm.reconcilingTimeout",
        "chat.confirm.reconcilingOffline",
        "chat.confirm.reconcilingInProgress",
        "chat.confirm.reconcilingIdle",
        "chat.confirm.reconcilingExpired",
        "chat.confirm.reconcilingExhaustedTitle",
        "chat.confirm.reconcilingExhausted",
        "chat.confirm.reconcilingUnavailable",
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

  it("hydrates persisted confirmation live_status (running, expired, idle, absent) and collects reconciling targets", () => {
    for (const lang of ["en", "el"]) {
      const tLang = i18n.getFixedT(lang);
      const notices = {
        inProgressNotice: tLang("chat.confirm.reconcilingInProgress"),
        expiredNotice: tLang("chat.confirm.reconcilingExpired"),
      };

      const running = chatConfirmMod.hydratePersistedConfirmationState(
        { state: "pending", outcome: null, live_status: "running" },
        notices,
      );
      assert.deepEqual(running, {
        state: "reconciling",
        outcome: notices.inProgressNotice,
        reconcileExhausted: false,
        shouldReconcile: true,
      });

      const expired = chatConfirmMod.hydratePersistedConfirmationState(
        { state: "pending", outcome: null, live_status: "expired" },
        notices,
      );
      assert.deepEqual(expired, {
        state: "cancelled",
        outcome: notices.expiredNotice,
        reconcileExhausted: false,
        shouldReconcile: false,
      });

      const idle = chatConfirmMod.hydratePersistedConfirmationState(
        { state: "pending", outcome: null, live_status: "idle" },
        notices,
      );
      assert.deepEqual(idle, {
        state: "pending",
        outcome: undefined,
        shouldReconcile: false,
      });

      const absent = chatConfirmMod.hydratePersistedConfirmationState(
        { state: "pending", outcome: null },
        notices,
      );
      assert.deepEqual(absent, {
        state: "pending",
        outcome: undefined,
        shouldReconcile: false,
      });

      const resolved = chatConfirmMod.hydratePersistedConfirmationState(
        { state: "resolved", outcome: "Done.", live_status: "expired" },
        notices,
      );
      assert.deepEqual(resolved, {
        state: "resolved",
        outcome: "Done.",
        shouldReconcile: false,
      });
    }

    const targets = chatConfirmMod.collectReconcilingConfirmations([
      {
        id: "msg-1",
        confirmations: [
          { token: "tok-run-1", state: "reconciling" },
          { token: "tok-exp-1", state: "cancelled" },
        ],
      },
      {
        id: "msg-2",
        confirmations: [
          { token: "tok-idle-1", state: "pending" },
          { token: "tok-run-2", state: "reconciling" },
        ],
      },
    ]);
    assert.deepEqual(targets, [
      { messageId: "msg-1", token: "tok-run-1" },
      { messageId: "msg-2", token: "tok-run-2" },
    ]);
  });

  it("detects stale confirmation context on thread switch, epoch change, or unmount", () => {
    // Active thread unchanged
    assert.equal(
      chatConfirmMod.isConfirmationContextStale({
        mounted: true,
        snapshotConversationId: 42,
        currentConversationId: 42,
        isEpochCurrent: true,
      }),
      false,
    );

    // Switched to another thread
    assert.equal(
      chatConfirmMod.isConfirmationContextStale({
        mounted: true,
        snapshotConversationId: 42,
        currentConversationId: 99,
        isEpochCurrent: true,
      }),
      true,
    );

    // Switched away and back to the same thread (epoch advanced)
    assert.equal(
      chatConfirmMod.isConfirmationContextStale({
        mounted: true,
        snapshotConversationId: 42,
        currentConversationId: 42,
        isEpochCurrent: false,
      }),
      true,
    );

    // Started a new chat when snapshot was null (epoch advanced)
    assert.equal(
      chatConfirmMod.isConfirmationContextStale({
        mounted: true,
        snapshotConversationId: null,
        currentConversationId: null,
        isEpochCurrent: false,
      }),
      true,
    );

    // Component unmounted
    assert.equal(
      chatConfirmMod.isConfirmationContextStale({
        mounted: false,
        snapshotConversationId: 42,
        currentConversationId: 42,
        isEpochCurrent: true,
      }),
      true,
    );
  });

  it("falls back immediately to exhausted recovery state with Cancel when conversationId is null", async () => {
    for (const lang of ["en", "el"]) {
      const tLang = i18n.getFixedT(lang);
      const pollingUpdate = chatConfirmMod.getReconcilingConfirmationUpdate({
        conversationId: 7,
        pollingOutcome: tLang("chat.confirm.reconcilingTimeout"),
        unavailableOutcome: tLang("chat.confirm.reconcilingUnavailable"),
      });
      assert.deepEqual(pollingUpdate, {
        state: "reconciling",
        outcome: tLang("chat.confirm.reconcilingTimeout"),
        reconcileExhausted: false,
        shouldPoll: true,
      });

      const nullConvUpdate = chatConfirmMod.getReconcilingConfirmationUpdate({
        conversationId: null,
        pollingOutcome: tLang("chat.confirm.reconcilingTimeout"),
        unavailableOutcome: tLang("chat.confirm.reconcilingUnavailable"),
      });
      assert.deepEqual(nullConvUpdate, {
        state: "reconciling",
        outcome: tLang("chat.confirm.reconcilingUnavailable"),
        reconcileExhausted: true,
        shouldPoll: false,
      });

      const html = await renderInLang(
        lang,
        React.createElement(ConfirmationCard, {
          confirmation: {
            token: "tok-null-conv",
            kind: "request_subtitles",
            state: nullConvUpdate.state,
            outcome: nullConvUpdate.outcome,
            reconcileExhausted: nullConvUpdate.reconcileExhausted,
          },
          username: "alex",
          onConfirm: () => {},
          onCancel: () => {},
          onCheckStatus: () => {},
        }),
      );
      assert.ok(html.includes(tLang("chat.confirm.reconcilingUnavailable")));
      assert.ok(html.includes(tLang("chat.confirm.cancel")));
      assert.ok(!html.includes("animate-spin"));
    }
  });

  it("wires live_status hydration, snapshot/epoch guards, and null conversationId fallback in Chat.tsx", () => {
    const chatSrc = readFileSync(new URL("../src/pages/Chat.tsx", import.meta.url), "utf8");

    // 1. mapHistoryMessage hydrates live_status
    const mapStart = chatSrc.indexOf("function mapHistoryMessage(");
    const mapEnd = chatSrc.indexOf("const ImageAttachIcon", mapStart);
    const mapBlock = chatSrc.slice(mapStart, mapEnd);
    assert.match(mapBlock, /hydratePersistedConfirmationState\(c,\s*notices\)/);

    // 2. openConversation hydrates and resumes reconciliation for running cards
    const openStart = chatSrc.indexOf("const openConversation = useCallback(");
    const openEnd = chatSrc.indexOf("const loadEarlierMessages = useCallback(", openStart);
    const openBlock = chatSrc.slice(openStart, openEnd);
    assert.match(openBlock, /mapHistoryMessage\(m,\s*historyNotices\)/);
    assert.match(openBlock, /collectReconcilingConfirmations\(hydratedMessages\)/);
    assert.match(openBlock, /reconcileConfirmation\(id,\s*messageId,\s*token\)/);

    // 3. loadEarlierMessages hydrates and resumes reconciliation for running cards
    const earlierStart = chatSrc.indexOf("const loadEarlierMessages = useCallback(");
    const earlierEnd = chatSrc.indexOf("const resolveConfirmation = useCallback(", earlierStart);
    const earlierBlock = chatSrc.slice(earlierStart, earlierEnd);
    assert.match(earlierBlock, /mapHistoryMessage\(m,\s*historyNotices\)/);
    assert.match(earlierBlock, /collectReconcilingConfirmations\(earlierMessages\)/);
    assert.match(earlierBlock, /reconcileConfirmation\(targetConvId,\s*messageId,\s*token\)/);

    // 4. resolveConfirmation snapshots conversationId & epoch before api.confirm and never re-reads conversationIdRef for polling
    const resolveStart = chatSrc.indexOf("const resolveConfirmation = useCallback(");
    const resolveEnd = chatSrc.indexOf("const checkConfirmationStatus = useCallback(", resolveStart);
    const resolveBlock = chatSrc.slice(resolveStart, resolveEnd);
    assert.match(resolveBlock, /const snapshotConversationId = conversationIdRef\.current;/);
    assert.match(resolveBlock, /const snapshotThreadEpoch = threadEpochRef\.current;/);
    assert.match(resolveBlock, /if \(isStaleContext\(\)\) return;/);
    assert.match(resolveBlock, /getReconcilingConfirmationUpdate\(/);
    assert.match(resolveBlock, /reconcileConfirmation\(snapshotConversationId,\s*messageId,\s*token\)/);
    assert.doesNotMatch(
      resolveBlock,
      /const convId = conversationIdRef\.current/,
      "resolveConfirmation must not re-read conversationIdRef.current after awaiting api.confirm",
    );

    // 5. checkConfirmationStatus transitions to exhausted recovery state when conversationIdRef.current is null
    const checkStart = chatSrc.indexOf("const checkConfirmationStatus = useCallback(");
    const checkEnd = chatSrc.indexOf("const cancelConfirmation = useCallback(", checkStart);
    const checkBlock = chatSrc.slice(checkStart, checkEnd);
    assert.match(checkBlock, /if \(convId == null\)/);
    assert.match(checkBlock, /reconcileExhausted:\s*true/);
    assert.match(checkBlock, /reconcilingUnavailable/);

    // 6. reconcileConfirmation bypasses offline cache while openConversation preserves offline reading
    const reconcileStart = chatSrc.indexOf("const reconcileConfirmation = useCallback(");
    const reconcileEnd = chatSrc.indexOf("const openConversation = useCallback(", reconcileStart);
    const reconcileBlock = chatSrc.slice(reconcileStart, reconcileEnd);
    assert.match(
      reconcileBlock,
      /api\.conversation\(conversationId,\s*\{[^}]*skipOfflineCache:\s*true/,
    );
    // 6. openConversation wires AbortSignal, peekApiCache, revalidate: "await", and isAbortError
    assert.match(openBlock, /const \{ epoch, signal \} = beginRequest\(\{ busy: false \}\);/);
    assert.match(openBlock, /peekApiCache<ConversationDetailResponse>\([\s\S]*?\/chat\/conversations\/\$\{id\}/);
    assert.match(openBlock, /revalidate:\s*"await"/);
    assert.match(openBlock, /if \(isAbortError\(err\) \|\| !isCurrentRequest\(epoch\)\) return;/);

    // 7. reconcileConfirmation wires per-token AbortController, force: true, isAbortError, and document.hidden / visibilitychange
    const recStart = chatSrc.indexOf("const reconcilingConfirmationsRef = useRef");
    const recEnd = chatSrc.indexOf("const openConversation = useCallback(", recStart);
    const recBlock = chatSrc.slice(recStart, recEnd);
    assert.match(recBlock, /controller:\s*AbortController \| null/);
    assert.match(recBlock, /entry\.controller\?\.abort\(\)/);
    assert.match(recBlock, /existing\.controller\?\.abort\(\)/);
    assert.match(recBlock, /api\.conversation\(conversationId,\s*\{\s*force:\s*true,\s*skipOfflineCache:\s*true,\s*signal:\s*controller\.signal/);
    assert.match(recBlock, /if \(isAbortError\(err\) \|\| controller\.signal\.aborted\)/);
    assert.match(recBlock, /document\.hidden/);
    assert.match(recBlock, /addEventListener\("visibilitychange",\s*onVisibilityChange\)/);
  });

  it("rejects offline reconciliation polls with NetworkError instead of returning cached live_status idle, then reconciles once online", async () => {
    const origLocalStorage = globalThis.localStorage;
    const map = new Map();
    globalThis.localStorage = {
      get length() {
        return map.size;
      },
      key(i) {
        return Array.from(map.keys())[i] ?? null;
      },
      getItem(k) {
        return map.has(k) ? map.get(k) : null;
      },
      setItem(k, v) {
        map.set(String(k), String(v));
      },
      removeItem(k) {
        map.delete(String(k));
      },
      clear() {
        map.clear();
      },
    };

    try {
      offlineStoreMod.saveOfflineUser({
        id: 1,
        username: "alex",
        email: "alex@example.com",
        avatar_url: null,
        role: "user",
        locale: "en",
        can_request: true,
      });

      const cachedIdleThread = {
        id: 88,
        title: "Andor Subtitles",
        has_more: false,
        next_before_id: null,
        messages: [
          {
            id: 501,
            role: "assistant",
            content: "Ready to request subtitles.",
            tools: [],
            confirmations: [
              {
                token: "tok-offline-drop",
                kind: "request_subtitles",
                payload: {},
                state: "pending",
                outcome: null,
                live_status: "idle",
              },
            ],
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
      };

      // Initial online thread open populates localStorage with live_status: "idle".
      globalThis.fetch = async () => jsonResponse(cachedIdleThread);
      await apiMod.api.conversation(88);
      assert.equal(
        offlineStoreMod.readOfflineConversation(88)?.messages?.[0]?.confirmations?.[0]?.live_status,
        "idle",
      );

      // Connectivity drops while confirming; reconciliation poll with skipOfflineCache: true must reject.
      globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
      };
      await assert.rejects(
        () => apiMod.api.conversation(88, { skipOfflineCache: true }),
        apiMod.NetworkError,
      );

      // Normal thread open without skipOfflineCache still serves the cached snapshot offline.
      const offlineOpen = await apiMod.api.conversation(88);
      assert.equal(offlineOpen.messages[0].confirmations[0].live_status, "idle");

      // Connectivity returns: live response resolves the confirmation and refreshes the offline snapshot.
      const liveResolvedThread = {
        ...cachedIdleThread,
        messages: [
          {
            ...cachedIdleThread.messages[0],
            confirmations: [
              {
                token: "tok-offline-drop",
                kind: "request_subtitles",
                payload: {},
                state: "resolved",
                outcome: "Greek subtitles requested for Andor.",
              },
            ],
          },
        ],
      };
      globalThis.fetch = async () => jsonResponse(liveResolvedThread);

      const liveConversation = await apiMod.api.conversation(88, { skipOfflineCache: true });
      const tEn = i18n.getFixedT("en");
      const reconciled = chatConfirmMod.reconcileConfirmationMessages(
        [
          {
            id: "m1",
            role: "assistant",
            content: "Ready to request subtitles.",
            tools: [],
            confirmations: [
              {
                token: "tok-offline-drop",
                kind: "request_subtitles",
                state: "reconciling",
                outcome: tEn("chat.confirm.reconcilingOffline"),
              },
            ],
          },
        ],
        "tok-offline-drop",
        liveConversation.messages,
        {
          idleNotice: tEn("chat.confirm.reconcilingIdle"),
          expiredNotice: tEn("chat.confirm.reconcilingExpired"),
        },
      );
      assert.equal(reconciled.reconciled, true);
      assert.equal(reconciled.messages[0].confirmations[0].state, "resolved");
      assert.equal(reconciled.messages[0].errorText, undefined);
      assert.equal(
        offlineStoreMod.readOfflineConversation(88)?.messages?.[0]?.confirmations?.[0]?.state,
        "resolved",
      );
    } finally {
      globalThis.localStorage = origLocalStorage;
    }
  });

  it("bypasses SWR cache, aborts in-flight confirmation polls on switch/unmount, and pauses/resumes on document.hidden without burning retry attempts", async () => {
    const timers = new Map();
    let nextTimerId = 1;
    globalThis.setTimeout = (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, ms });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      timers.delete(id);
    };

    const docListeners = new Map();
    const prevDoc = globalThis.document;
    globalThis.document = {
      hidden: false,
      visibilityState: "visible",
      documentElement: { lang: "en" },
      addEventListener(type, fn) {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    };
    const dispatchVisibility = (hidden) => {
      globalThis.document.hidden = hidden;
      globalThis.document.visibilityState = hidden ? "hidden" : "visible";
      for (const fn of docListeners.get("visibilitychange") ?? []) {
        fn();
      }
    };

    const requests = [];
    globalThis.fetch = (url, init = {}) => {
      let resolveReq;
      let rejectReq;
      const entry = {
        url: String(url),
        signal: init.signal,
        aborted: false,
        resolve(payload) {
          resolveReq(jsonResponse(payload));
        },
        reject(err) {
          rejectReq(err);
        },
      };
      requests.push(entry);
      return new Promise((resolve, reject) => {
        resolveReq = resolve;
        rejectReq = reject;
        const onAbort = () => {
          entry.aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        };
        if (init.signal?.aborted) {
          onAbort();
          return;
        }
        init.signal?.addEventListener("abort", onAbort, { once: true });
      });
    };

    // Harness mirroring Chat.tsx's reconcileConfirmation + visibilitychange lifecycle
    const tracked = new Map();
    let currentConversationId = 7;
    let exhaustedCount = 0;

    const clearAll = () => {
      for (const e of tracked.values()) {
        if (e.timerId !== null) clearTimeout(e.timerId);
        e.controller?.abort();
      }
      tracked.clear();
    };

    const reconcile = async (conversationId, messageId, token) => {
      if (currentConversationId !== conversationId) {
        const existing = tracked.get(token);
        if (existing) {
          if (existing.timerId !== null) clearTimeout(existing.timerId);
          existing.controller?.abort();
          tracked.delete(token);
        }
        return;
      }
      const existing = tracked.get(token);
      if (existing?.timerId !== null && existing?.timerId !== undefined) {
        clearTimeout(existing.timerId);
        existing.timerId = null;
      }
      if (existing?.controller) {
        existing.controller.abort();
        existing.controller = null;
      }
      const attemptsSoFar = existing?.attempts ?? 0;
      if (globalThis.document.hidden) {
        tracked.set(token, { conversationId, messageId, timerId: null, controller: null, attempts: attemptsSoFar });
        return;
      }
      const controller = new AbortController();
      tracked.set(token, { conversationId, messageId, timerId: null, controller, attempts: attemptsSoFar });
      try {
        await apiMod.api.conversation(conversationId, { force: true, signal: controller.signal });
      } catch (err) {
        if (apiMod.isAbortError(err) || controller.signal.aborted) return;
      }
      const cur = tracked.get(token);
      if (controller.signal.aborted || currentConversationId !== conversationId || !cur) return;
      cur.controller = null;
      cur.attempts += 1;
      if (cur.attempts < 15) {
        if (globalThis.document.hidden) return;
        cur.timerId = setTimeout(() => {
          void reconcile(conversationId, messageId, token);
        }, 4_000);
      } else {
        tracked.delete(token);
        exhaustedCount += 1;
      }
    };

    const onVisibilityChange = () => {
      if (globalThis.document.hidden) {
        for (const e of tracked.values()) {
          if (e.timerId !== null) {
            clearTimeout(e.timerId);
            e.timerId = null;
          }
          if (e.controller) {
            e.controller.abort();
            e.controller = null;
          }
        }
        return;
      }
      for (const [token, e] of Array.from(tracked.entries())) {
        if (e.conversationId === currentConversationId) {
          void reconcile(e.conversationId, e.messageId, token);
        }
      }
    };
    globalThis.document.addEventListener("visibilitychange", onVisibilityChange);

    const flushMicrotasks = async (rounds = 12) => {
      for (let i = 0; i < rounds; i++) {
        await new Promise((r) => queueMicrotask(r));
      }
    };

    try {
      // Seed SLOW cache for thread 7; confirmation poll must still hit network via { force: true }
      apiMod.setApiCache("/chat/conversations/7", { id: 7, title: "Cached", messages: [] });
      assert.ok(apiMod.peekApiCache("/chat/conversations/7"));

      // 1. Poll starts while hidden -> no network call, 0 attempts consumed
      dispatchVisibility(true);
      await reconcile(7, "m1", "tok-1");
      assert.equal(requests.length, 0, "hidden tab must skip confirmation poll");
      assert.equal(tracked.get("tok-1")?.attempts, 0, "hidden skip must not consume retry attempts");
      assert.equal(timers.size, 0, "hidden tab must not schedule retry timer");

      // 2. Tab becomes visible -> resumes immediately with { force: true } bypassing cache
      dispatchVisibility(false);
      assert.equal(requests.length, 1, "visibilitychange to visible must resume polling");
      requests[0].resolve({ id: 7, title: "Poll 1", messages: [] });
      await flushMicrotasks();
      assert.equal(tracked.get("tok-1")?.attempts, 1);
      assert.equal(timers.size, 1, "non-reconciled poll schedules 4s retry timer");

      // 3. Tab hides while timer is pending -> cancels timer without losing token or incrementing attempts
      dispatchVisibility(true);
      assert.equal(timers.size, 0, "hiding tab must clear pending retry timer");
      assert.equal(tracked.get("tok-1")?.attempts, 1, "hiding tab must preserve attempt count");

      // 4. Tab becomes visible -> starts poll 2; switching threads aborts it cleanly
      dispatchVisibility(false);
      assert.equal(requests.length, 2);
      currentConversationId = 8;
      clearAll();
      await flushMicrotasks();
      assert.equal(requests[1].aborted, true, "thread switch/unmount must abort in-flight confirmation poll");
      assert.equal(timers.size, 0, "aborted poll must not schedule a retry timer");
      assert.equal(exhaustedCount, 0, "aborted poll must not mark confirmation exhausted");
    } finally {
      globalThis.document.removeEventListener("visibilitychange", onVisibilityChange);
      globalThis.document = prevDoc;
    }
  });
});
