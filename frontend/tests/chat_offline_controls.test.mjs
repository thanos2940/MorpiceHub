import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { AuthProvider } = await server.ssrLoadModule("./src/auth.tsx");
const { ConfirmationCard } = await server.ssrLoadModule(
  "./src/components/ChatConfirmationCards.tsx",
);
const { ChatHistoryContent } = await server.ssrLoadModule(
  "./src/components/ChatHistorySheet.tsx",
);
const { ChatWidgets, preloadAllUserChatWidgets } = await server.ssrLoadModule(
  "./src/components/ChatWidgets.tsx",
);
const { AdminChatWidget, preloadAllAdminChatWidgets } = await server.ssrLoadModule(
  "./src/components/AdminChatWidgets.tsx",
);
await Promise.all([preloadAllUserChatWidgets(), preloadAllAdminChatWidgets()]);
const {
  StatusCard,
  MessageBubble,
  ChatHistorySidebar,
  ChatComposer,
  ErrorNotice,
} = await server.ssrLoadModule("./src/pages/Chat.tsx");

test.after(() => server.close());

async function renderInLang(lang, element) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AuthProvider, null, element),
      ),
    ),
  );
}

test("ConfirmationCard disables Confirm, Cancel, and Check Status offline and renders EN/EL offline notice", async () => {
  const pendingConfirmation = {
    token: "tok-offline-1",
    kind: "request_media",
    state: "pending",
    candidates: [
      {
        rating_key: "rk-1",
        title: "Dune: Part Two",
        year: 2024,
        media_type: "movie",
      },
    ],
  };

  for (const lang of ["en", "el"]) {
    const html = await renderInLang(
      lang,
      React.createElement(ConfirmationCard, {
        confirmation: pendingConfirmation,
        username: "alex",
        offline: true,
        onConfirm: () => {},
        onCancel: () => {},
      }),
    );
    const notice = i18n.t("chat.confirm.offlineNotice");
    assert.ok(html.includes(notice), `${lang} offline notice should render on pending card`);
    assert.match(html, /role="status"/, `${lang} offline notice should expose role=status`);
    const disabledBtns = html.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
    assert.equal(disabledBtns.length, 2, `${lang} Cancel and Confirm must both be disabled offline`);
  }

  // Active reconciling card disables Check Status offline
  const reconcilingActive = {
    token: "tok-offline-2",
    kind: "contact_owner",
    state: "reconciling",
    reconcileExhausted: false,
  };
  const activeHtml = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: reconcilingActive,
      username: "alex",
      offline: true,
      onConfirm: () => {},
      onCancel: () => {},
      onCheckStatus: () => {},
    }),
  );
  assert.ok(
    activeHtml.includes(i18n.t("chat.confirm.offlineNotice")),
    "active reconciling card should show offline notice",
  );
  assert.equal(
    (activeHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length,
    1,
    "Check Status button must be disabled offline while reconciling",
  );

  // Exhausted reconciling card disables both Cancel and Check Status offline
  const reconcilingExhausted = {
    ...reconcilingActive,
    reconcileExhausted: true,
  };
  const exhaustedHtml = await renderInLang(
    "el",
    React.createElement(ConfirmationCard, {
      confirmation: reconcilingExhausted,
      username: "alex",
      offline: true,
      onConfirm: () => {},
      onCancel: () => {},
      onCheckStatus: () => {},
    }),
  );
  assert.ok(
    exhaustedHtml.includes(i18n.t("chat.confirm.offlineNotice")),
    "exhausted reconciling card should show EL offline notice",
  );
  assert.equal(
    (exhaustedHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length,
    2,
    "both Cancel and Check Status must be disabled offline when reconciliation is exhausted",
  );
});

test("StatusCard disables stream action and download status buttons when offline", async () => {
  const session = {
    session_key: "s-1",
    title: "Dune: Part Two",
    state: "playing",
    diagnosis: { is_transcoding: true, transcode_speed: 0.8, reasons: [] },
  };
  const downloads = [
    {
      title: "Severance S02E01",
      progress: 42,
      state: "downloading",
      stuck: false,
    },
  ];

  const offlineHtml = await renderInLang(
    "en",
    React.createElement(StatusCard, {
      session,
      downloads,
      offline: true,
      lang: "en",
      onAsk: () => {},
    }),
  );
  const offlineDisabled = offlineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(
    offlineDisabled.length,
    2,
    "StatusCard must disable both stream action and download status buttons when offline",
  );

  const onlineHtml = await renderInLang(
    "en",
    React.createElement(StatusCard, {
      session,
      downloads,
      offline: false,
      lang: "en",
      onAsk: () => {},
    }),
  );
  const onlineDisabled = onlineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(
    onlineDisabled.length,
    0,
    "StatusCard buttons must stay enabled when online",
  );
});

test("MessageBubble disables prompt/escalate chips and ErrorNotice retry offline while keeping Copy and focus-composer chip enabled", async () => {
  const assistantMessage = {
    id: "m-1",
    role: "assistant",
    content: "I found Dune: Part Two (2024) and it's ready to add to your server.",
    tools: [],
    options: [
      { label: "Check subtitles", prompt: "Check subtitles", intent: "default" },
      { label: "Report issue", prompt: "Report issue", intent: "escalate" },
      { label: "Something else", prompt: "Something else", intent: "other" },
    ],
    error: "assistant_error",
    retryPayload: { text: "Add Dune", stream: null, options: {} },
  };

  const offlineHtml = await renderInLang(
    "en",
    React.createElement(MessageBubble, {
      message: assistantMessage,
      username: "alex",
      ownerName: "Owner",
      isLatestAssistant: true,
      offline: true,
      isBusy: false,
      onConfirm: () => {},
      onCancel: () => {},
      onSelectOption: () => {},
      onRetry: () => {},
    }),
  );

  const buttons = [...offlineHtml.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
  const copyBtn = buttons.find((b) => b.includes("Copy"));
  const subtitlesChip = buttons.find((b) => b.includes("Check subtitles"));
  const escalateChip = buttons.find((b) => b.includes("Report issue"));
  const otherChip = buttons.find((b) => b.includes("Something else"));
  const retryBtn = buttons.find((b) => b.includes(i18n.t("common.retry")));

  assert.ok(copyBtn && !copyBtn.includes('disabled=""'), "Copy button must stay enabled offline");
  assert.ok(subtitlesChip && subtitlesChip.includes('disabled=""'), "Prompt chip must be disabled offline");
  assert.ok(escalateChip && escalateChip.includes('disabled=""'), "Escalate chip must be disabled offline");
  assert.ok(otherChip && !otherChip.includes('disabled=""'), "Local focus-composer ('other') chip must stay enabled offline");
  assert.ok(retryBtn && retryBtn.includes('disabled=""'), "ErrorNotice retry button must be disabled offline");

  // Direct check on ErrorNotice disabled prop
  const errHtml = await renderInLang(
    "en",
    React.createElement(ErrorNotice, {
      code: "assistant_error",
      onRetry: () => {},
      disabled: true,
    }),
  );
  assert.match(errHtml, /disabled=""/, "ErrorNotice retry button must honor disabled prop");
});

test("ChatWidgets and AdminChatWidget disable action buttons when disabled=true", async () => {
  const mediaWidget = {
    kind: "media_status",
    title: "Dune: Part Two",
    year: 2024,
    media_type: "movie",
    on_server: true,
    in_library: true,
  };
  const widgetHtml = await renderInLang(
    "en",
    React.createElement(ChatWidgets, {
      widgets: [mediaWidget],
      onActionPrompt: () => {},
      disabled: true,
    }),
  );
  const widgetBtns = widgetHtml.match(/<button[^>]*>/g) ?? [];
  assert.ok(widgetBtns.length > 0, "MediaStatusWidget should render action button");
  for (const btn of widgetBtns) {
    assert.ok(btn.includes('disabled=""'), "ChatWidgets action button must be disabled when disabled=true");
  }

  const adminApprovalsWidget = {
    kind: "admin_approvals",
    configured: true,
    items: [
      {
        request_id: "42",
        title: "Dune: Part Two",
        media_type: "movie",
        requester: "alex",
      },
    ],
  };
  const adminHtml = await renderInLang(
    "en",
    React.createElement(AdminChatWidget, {
      widget: adminApprovalsWidget,
      onActionPrompt: () => {},
      disabled: true,
    }),
  );
  const adminBtns = adminHtml.match(/<button[^>]*>/g) ?? [];
  assert.ok(adminBtns.length >= 2, "AdminApprovalsWidget should render approve/reject buttons");
  for (const btn of adminBtns) {
    assert.ok(btn.includes('disabled=""'), "AdminChatWidget action buttons must be disabled when disabled=true");
  }
});

test("ChatHistorySidebar and ChatHistoryContent disable delete buttons offline in EN and EL while keeping open-thread enabled", async () => {
  const history = [
    { id: 10, title: "Dune subtitles", updated_at: "2026-12-23T12:00:00Z" },
  ];

  for (const lang of ["en", "el"]) {
    const expectedLabel = i18n.t("chat.deleteOffline", {
      lng: lang,
      title: "Dune subtitles",
    });

    const contentHtml = await renderInLang(
      lang,
      React.createElement(ChatHistoryContent, {
        onClose: () => {},
        history,
        offline: true,
        conversationId: null,
        lang,
        onNewChat: () => {},
        onOpenConversation: () => {},
        onRemoveConversation: () => {},
      }),
    );
    const contentButtons = [...contentHtml.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    const contentDelete = contentButtons.find((b) => b.includes(expectedLabel));
    const contentOpen = contentButtons.find((b) => b.includes("Dune subtitles") && !b.includes(expectedLabel));
    assert.ok(contentDelete && contentDelete.includes('disabled=""'), `${lang} mobile delete button must be disabled offline`);
    assert.ok(contentOpen && !contentOpen.includes('disabled=""'), `${lang} mobile open-thread button must stay enabled offline`);

    // ChatHistorySidebar uses SidebarSlot portal only on client; test source + direct render safety
    const sidebarHtml = await renderInLang(
      lang,
      React.createElement(ChatHistorySidebar, {
        history,
        offline: true,
        conversationId: null,
        lang,
        onNewChat: () => {},
        onOpenConversation: () => {},
        onRemoveConversation: () => {},
      }),
    );
    if (sidebarHtml.includes("Dune subtitles")) {
      assert.ok(sidebarHtml.includes(expectedLabel), `${lang} desktop delete button must use deleteOffline label`);
    }
  }
});

test("ChatComposer.setDraft populates draft offline without auto-sending on reconnect", async () => {
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  class StubEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.nodeType = 1;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this.attributes = new Map();
      this._value = "";
      this.defaultValue = "";
      this.disabled = false;
      this.scrollHeight = 44;
    }
    get firstChild() { return this.children[0] ?? null; }
    get value() { return this._value; }
    set value(v) { this._value = v == null ? "" : String(v); }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "disabled") this.disabled = true;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener() {}
    removeEventListener() {}
    focus() {}
  }
  class StubText {
    constructor(t) { this.nodeType = 3; this.nodeValue = String(t); this.parentNode = null; }
  }
  const stubDoc = {
    nodeType: 9,
    documentElement: { lang: "en" },
    body: new StubEl("body"),
    createElement(tag) { const el = new StubEl(tag); el.ownerDocument = stubDoc; return el; },
    createElementNS(_ns, tag) { const el = new StubEl(tag); el.ownerDocument = stubDoc; return el; },
    createTextNode(t) { const n = new StubText(t); n.ownerDocument = stubDoc; return n; },
    addEventListener() {},
    removeEventListener() {},
  };
  class StubIFrameEl extends StubEl {}
  const stubWin = {
    document: stubDoc,
    HTMLElement: StubEl,
    HTMLIFrameElement: StubIFrameEl,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  stubDoc.defaultView = stubWin;

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  globalThis.window = stubWin;
  globalThis.document = stubDoc;
  globalThis.HTMLElement = StubEl;
  globalThis.HTMLIFrameElement = StubIFrameEl;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const container = stubDoc.createElement("div");
  const root = createRoot(container);
  const composerRef = React.createRef();
  const submitted = [];

  function findByTag(node, tag, out = []) {
    if (!node) return out;
    if (node.tagName === tag) out.push(node);
    if (Array.isArray(node.children)) {
      for (const c of node.children) findByTag(c, tag, out);
    }
    return out;
  }

  try {
    await act(async () => {
      root.render(
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(ChatComposer, {
            ref: composerRef,
            variant: "landing",
            offline: true,
            hasPendingImage: false,
            onAttachImageClick: () => {},
            onPaste: () => {},
            onSubmit: (text) => submitted.push(text),
            lang: "en",
          }),
        ),
      );
    });

    await act(async () => {
      composerRef.current.setDraft("Check Greek subtitles for Dune: Part Two");
    });

    const textareas = findByTag(container, "TEXTAREA");
    assert.equal(textareas.length, 1);
    assert.equal(textareas[0].value, "Check Greek subtitles for Dune: Part Two");

    const submitButtons = findByTag(container, "BUTTON").filter((b) => b.getAttribute("type") === "submit" || b.type === "submit");
    assert.equal(submitButtons.length, 1);
    assert.equal(submitButtons[0].disabled, true, "Send button must remain disabled offline with a draft");

    // Flip offline -> false: draft must stay in composer and NOT auto-send
    await act(async () => {
      root.render(
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(ChatComposer, {
            ref: composerRef,
            variant: "landing",
            offline: false,
            hasPendingImage: false,
            onAttachImageClick: () => {},
            onPaste: () => {},
            onSubmit: (text) => submitted.push(text),
            lang: "en",
          }),
        ),
      );
    });

    assert.equal(submitted.length, 0, "Preserved draft must NOT auto-send on reconnect");
    assert.equal(findByTag(container, "TEXTAREA")[0].value, "Check Greek subtitles for Dune: Part Two");
    assert.equal(submitButtons[0].disabled, false, "Send button should enable after reconnect");
  } finally {
    try {
      await act(async () => {
        root.unmount();
      });
    } catch {
      // Ignore unmount cleanup errors
    }
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

test("Chat.tsx guards all mutating/network handlers offline, preserves contextual subtitle/stream drafts, and keeps memo bail-outs", () => {
  const source = fs.readFileSync(new URL("../src/pages/Chat.tsx", import.meta.url), "utf8");

  // Handler offlineRef.current guards with feedback (no silent return)
  assert.match(
    source,
    /if \(offlineRef\.current\) \{\s*notifyOfflineAction\(\);\s*return;\s*\}\s*const forceNew/,
    "send() must notify offline instead of returning silently",
  );
  assert.match(
    source,
    /const loadEarlierMessages = useCallback\(async \(\) => \{\s*if \(loadingEarlierRef\.current\) return;\s*if \(offlineRef\.current\) \{\s*notifyOfflineAction\(\);\s*return;\s*\}/,
    "loadEarlierMessages() must guard offlineRef.current with feedback",
  );
  assert.match(
    source,
    /const removeConversation = useCallback\(\s*\(id: number\) => \{\s*if \(offlineRef\.current\) \{\s*notifyOfflineAction\(\);\s*return;\s*\}/,
    "removeConversation() must guard offlineRef.current without hiding row or showing Undo toast",
  );
  assert.match(
    source,
    /const resolveConfirmation = useCallback\(\s*async \([^)]*\) => \{\s*if \(isBusy\(\)\) return;\s*if \(offlineRef\.current\) \{\s*notifyOfflineAction\(\);\s*return;\s*\}/,
    "resolveConfirmation() must guard offlineRef.current with feedback",
  );
  assert.match(
    source,
    /const checkConfirmationStatus = useCallback\(\s*\([^)]*\) => \{\s*if \(offlineRef\.current\) \{\s*notifyOfflineAction\(\);\s*return;\s*\}/,
    "checkConfirmationStatus() must guard offlineRef.current with feedback",
  );
  assert.match(
    source,
    /const cancelConfirmation = useCallback\(\s*async \([^)]*\) => \{\s*if \(isBusy\(\)\) return;\s*if \(offlineRef\.current\) \{\s*notifyOfflineAction\(\);\s*return;\s*\}/,
    "cancelConfirmation() must guard offlineRef.current without mutating local cancelled state",
  );

  // Offline contextual navigation preserves draft + subtitle context + clears nav state + shows toast
  assert.match(
    source,
    /if \(state\.prompt\) \{\s*if \(offlineRef\.current\) \{[\s\S]*?pendingSubtitleContextRef\.current = subtitleDraftContext;[\s\S]*?\.setDraft\(state\.prompt\)[\s\S]*?clearNavState\(\);[\s\S]*?chat\.offlineDraftTitle/,
    "Contextual navigation offline must save subtitle context, populate composer draft, clear nav state, and show draft toast",
  );

  // Load earlier button disabled offline
  assert.match(
    source,
    /disabled=\{loadingEarlier \|\| offline\}/,
    "loadEarlier button must be disabled when offline",
  );

  // Memo bail-outs preserved
  assert.match(source, /export const MessageBubble = memo\(function MessageBubble/);
  assert.match(source, /export const ChatHistorySidebar = memo\(function ChatHistorySidebar/);
  const historySheetSrc = fs.readFileSync(
    new URL("../src/components/ChatHistorySheet.tsx", import.meta.url),
    "utf8",
  );
  assert.match(historySheetSrc, /export const ChatHistoryContent = memo\(function ChatHistoryContent/);

  // Mobile landing hides disabled quick-ask chips offline while preserving sm+ and online chips
  assert.match(source, /\{\(!offline \|\| isSmUp\) && \(/);
});

test("ChatComposer renders concise single-line offline pill in EN and EL with centered buttons and truncated placeholder", async () => {
  for (const [lang, expected] of [
    ["en", "Offline"],
    ["el", "Εκτός σύνδεσης"],
  ]) {
    const html = await renderInLang(
      lang,
      React.createElement(ChatComposer, {
        variant: "landing",
        offline: true,
        hasPendingImage: false,
        onAttachImageClick: () => {},
        onPaste: () => {},
        onSubmit: () => {},
        lang,
      }),
    );
    assert.equal(i18n.t("chat.offlinePlaceholder", { lng: lang }), expected);
    assert.ok(html.includes(`>${expected}</span>`), `${lang} offline placeholder should render concise copy`);
    assert.match(html, /<form[^>]*flex-row gap-1\.5 items-center[^>]*min-h-\[60px\] p-2/);
    assert.match(html, /<span[^>]*truncate[^>]*>/);
  }
});
