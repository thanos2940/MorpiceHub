import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

FRONTEND_DIR = Path(__file__).resolve().parent.parent
PORT = 4181

INIT_SCRIPT = r"""
(() => {
  const profiler = {
    counts: {},
    durations: {},
    events: [],
  };

  window.__ON_PROFILER__ = (id, phase, actualDuration, baseDuration, startTime, commitTime) => {
    profiler.counts[id] = (profiler.counts[id] || 0) + 1;
    profiler.durations[id] = (profiler.durations[id] || 0) + actualDuration;
    profiler.events.push({ id, phase, actualDuration, commitTime });
  };

  window.__PROFILER__ = {
    reset() {
      profiler.counts = {};
      profiler.durations = {};
      profiler.events = [];
    },
    get() {
      return JSON.parse(JSON.stringify(profiler));
    },
  };

  // Build 20 historical messages (10 turns) with Markdown & options
  const twentyMessages = [];
  for (let i = 0; i < 10; i++) {
    twentyMessages.push({
      role: "user",
      content: `User question #${i + 1}: Why is my stream buffering on Apple TV?`,
      tools: [],
    });
    twentyMessages.push({
      role: "assistant",
      content: `Assistant answer #${i + 1}: **Direct Play** is active for *Movie ${i + 1}*. Check your \`bitrate\` settings.\n\n[Options: Try lower bitrate | Check subtitles | Other]`,
      tools: [{ name: "check_stream" }],
      widgets: [],
      options: [],
      confirmations: [],
    });
  }

  const historyList = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1,
    title: `Conversation #${i + 1} about Plex streaming`,
    updated_at: new Date(Date.now() - i * 3600_000).toISOString(),
  }));

  window.__SSE_CONTROLLERS__ = [];

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const jsonResp = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/api/auth/me")) {
      return jsonResp({ id: 1, username: "demo", role: "user", locale: "en", email: "demo@example.com" });
    }
    if (url.includes("/api/config") || url.includes("/api/app-config")) {
      return jsonResp({ owner_name: "Owner", hub_name: "MorpiceHub" });
    }
    if (url.includes("/api/chat/conversations/1")) {
      return jsonResp({ id: 1, title: "Conversation #1", messages: twentyMessages });
    }
    if (url.includes("/api/chat/conversations")) {
      return jsonResp({ conversations: historyList });
    }
    if (url.includes("/api/status/mine") || url.includes("/api/my-status")) {
      return jsonResp({ sessions: [] });
    }
    if (url.includes("/api/downloads")) {
      return jsonResp({ downloads: [] });
    }
    if (url.includes("/api/playback/checkup") || url.includes("/api/checkup")) {
      return jsonResp({ issue: null });
    }
    if (url.includes("/api/escalations")) {
      return jsonResp({ escalations: [] });
    }
    if (url.includes("/api/requests")) {
      return jsonResp({ requests: [], quota: null });
    }
    if (url.includes("/api/chat/stream") || (url.includes("/api/chat") && init?.method === "POST")) {
      const encoder = new TextEncoder();
      const signal = init?.signal;
      let ctrl;
      const stream = new ReadableStream({
        start(controller) {
          ctrl = {
            aborted: false,
            sendEvent(ev) {
              if (this.aborted) return;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
            },
            close() {
              try { controller.close(); } catch {}
            },
          };
          if (signal) {
            signal.addEventListener("abort", () => {
              ctrl.aborted = true;
              try { controller.error(new DOMException("Aborted", "AbortError")); } catch {}
            });
          }
          window.__SSE_CONTROLLERS__.push(ctrl);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (url.includes("/api/")) {
      return jsonResp({});
    }
    return origFetch(input, init);
  };
})();
"""


def wait_for_server(url: str, timeout: float = 20.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            urllib.request.urlopen(url, timeout=1)
            return True
        except Exception:
            time.sleep(0.2)
    return False


def main() -> None:
    env = os.environ.copy()
    env["PROFILER_PORT"] = str(PORT)
    server = subprocess.Popen(
        ["node", "tests/vite_profiler_server.mjs"],
        cwd=str(FRONTEND_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        if not wait_for_server(f"http://127.0.0.1:{PORT}"):
            stderr = server.stderr.read().decode() if server.stderr else ""
            raise RuntimeError(f"Profiler Vite server failed to start:\n{stderr}")

        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path="/usr/bin/google-chrome",
                headless=True,
                args=["--no-sandbox", "--disable-gpu"],
            )
            context = browser.new_context(viewport={"width": 390, "height": 844})
            page = context.new_page()
            page_errors = []
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.add_init_script(INIT_SCRIPT)

            page.goto(f"http://127.0.0.1:{PORT}/", wait_until="networkidle")
            if page_errors:
                raise RuntimeError(f"Page errors on load: {page_errors}")
            page.wait_for_selector("button[aria-label='History']", timeout=10000)

            # Open history sheet and verify Sheet accessibility + 300ms exit animation
            history_btn = page.locator("button[aria-label='History']")
            history_btn.focus()
            history_btn.click()
            page.wait_for_selector("[role='dialog'] >> text=Conversation #1 about Plex streaming", timeout=5000)

            # Verify #root is inert while sheet is open
            root_inert_open = page.evaluate("() => Boolean(document.getElementById('root')?.inert)")
            assert root_inert_open is True, "Expected #root to be inert while Sheet is open"

            # Capture screenshot of mobile history sheet
            page.screenshot(path="/tmp/chat_mobile_history_sheet.png")

            # Test Escape closes Sheet while preserving 300ms exit animation & focus restoration
            page.keyboard.press("Escape")
            page.wait_for_timeout(50)
            dialog_during_exit = page.locator("[role='dialog']").count()
            root_inert_closing = page.evaluate("() => Boolean(document.getElementById('root')?.inert)")
            assert dialog_during_exit == 1, f"Expected Sheet dialog to stay mounted during 300ms exit animation, got {dialog_during_exit}"
            assert root_inert_closing is False, "Expected #root inert to clear on close"
            page.wait_for_timeout(350)
            dialog_after_exit = page.locator("[role='dialog']").count()
            assert dialog_after_exit == 0, f"Expected Sheet dialog to unmount after 300ms exit, got {dialog_after_exit}"
            focus_restored = page.evaluate("() => document.activeElement?.getAttribute('aria-label') === 'History'")
            assert focus_restored is True, "Expected focus to be restored to History button after closing Sheet"

            # Now open Conversation #1 (20 messages)
            history_btn.click()
            page.wait_for_selector("[role='dialog'] >> text=Conversation #1 about Plex streaming", timeout=5000)
            page.click("[role='dialog'] >> text=Conversation #1 about Plex streaming")
            page.wait_for_selector("text=Assistant answer #10", timeout=10000)
            page.wait_for_timeout(450)

            # Capture screenshot of 20-message mobile chat thread
            page.screenshot(path="/tmp/chat_thread_mobile.png")

            # Test "Other" option chip focuses ChatComposer via imperative ref handle
            other_btn = page.locator("button:has-text('Other')").last
            other_btn.click()
            focused_tag = page.evaluate("() => document.activeElement?.tagName")
            assert focused_tag == "TEXTAREA", f"Expected 'Other' option chip to focus textarea, got {focused_tag}"

            # =================================================================
            # TEST 1: Typing 50 characters in a 20-message thread
            # =================================================================
            textarea = page.locator("textarea").last
            textarea.click()
            page.evaluate("window.__PROFILER__.reset()")
            t0 = time.perf_counter()
            textarea.type("a" * 50, delay=4)
            typing_ms = (time.perf_counter() - t0) * 1000
            page.wait_for_timeout(100)
            typing_prof = page.evaluate("window.__PROFILER__.get()")

            assert typing_prof["counts"].get("MessageBubble:historical", 0) == 0, f"Historical MessageBubble committed during typing: {typing_prof['counts']}"
            assert typing_prof["counts"].get("MessageBubble:latest", 0) == 0, f"Latest MessageBubble committed during typing: {typing_prof['counts']}"
            assert typing_prof["counts"].get("ChatHistorySidebar", 0) == 0, f"ChatHistorySidebar committed during typing: {typing_prof['counts']}"
            assert typing_prof["counts"].get("ChatHistorySheet", 0) == 0, f"ChatHistorySheet committed during typing: {typing_prof['counts']}"
            assert typing_prof["counts"].get("ChatComposer", 0) >= 50, f"Expected ChatComposer to handle 50 keystrokes: {typing_prof['counts']}"

            # =================================================================
            # TEST 2: Streaming 200 rapid SSE "text" tokens
            # =================================================================
            textarea.press("Enter")
            page.wait_for_function("window.__SSE_CONTROLLERS__.length >= 1", timeout=5000)
            page.wait_for_timeout(100)

            page.evaluate("window.__PROFILER__.reset()")
            expected_text = "".join(f"tok{i} " for i in range(200))
            t0 = time.perf_counter()
            page.evaluate("""async () => {
              const ctrl = window.__SSE_CONTROLLERS__[window.__SSE_CONTROLLERS__.length - 1];
              for (let i = 0; i < 200; i++) {
                ctrl.sendEvent({ type: "text", text: `tok${i} ` });
                if (i % 20 === 19) {
                  await new Promise((r) => setTimeout(r, 1));
                }
              }
            }""")
            page.wait_for_timeout(150)
            stream_ms = (time.perf_counter() - t0) * 1000
            stream_prof = page.evaluate("window.__PROFILER__.get()")

            # Finish stream
            page.evaluate("""() => {
              const ctrl = window.__SSE_CONTROLLERS__[window.__SSE_CONTROLLERS__.length - 1];
              ctrl.sendEvent({ type: "done", conversation_id: 1 });
              ctrl.close();
            }""")
            page.wait_for_timeout(150)

            has_expected = page.evaluate(
                "(expected) => document.body.innerText.includes(expected.trim())",
                expected_text,
            )
            assert has_expected is True, "Streamed 200 tokens did not match exact concatenated text"
            assert stream_prof["counts"].get("MessageBubble:historical", 0) == 0, f"Historical MessageBubble committed during streaming: {stream_prof['counts']}"
            assert stream_prof["counts"].get("ChatHistorySidebar", 0) == 0, f"ChatHistorySidebar committed during streaming: {stream_prof['counts']}"
            assert stream_prof["counts"].get("ChatHistorySheet", 0) == 0, f"ChatHistorySheet committed during streaming: {stream_prof['counts']}"
            # 200 tokens over ~20ms should batch into far fewer commits than 200 (<= 1 per frame)
            chat_commits_200 = stream_prof["counts"].get("ChatPage", 0)
            assert 1 <= chat_commits_200 <= 25, f"Expected rAF-batched commits (<=25) for 200 rapid tokens, got {chat_commits_200}"

            # =================================================================
            # TEST 3: Non-text SSE events & stopGenerating flush ordering
            # =================================================================
            textarea.fill("check tools and ordering")
            textarea.press("Enter")
            page.wait_for_function("window.__SSE_CONTROLLERS__.length >= 2", timeout=5000)
            page.wait_for_timeout(100)

            page.evaluate("""() => {
              const ctrl = window.__SSE_CONTROLLERS__[window.__SSE_CONTROLLERS__.length - 1];
              ctrl.sendEvent({ type: "text", text: "BeforeTool " });
              ctrl.sendEvent({ type: "tool", name: "check_stream", status: "running" });
              ctrl.sendEvent({ type: "tool", name: "check_stream", status: "done" });
              ctrl.sendEvent({ type: "text", text: "BeforeOptions " });
              ctrl.sendEvent({ type: "options", options: [{ label: "CustomOptA", prompt: "A" }] });
              ctrl.sendEvent({ type: "text", text: "BeforeDone" });
              ctrl.sendEvent({ type: "done", conversation_id: 1 });
              ctrl.close();
            }""")
            page.wait_for_timeout(150)
            order_ok = page.evaluate("""() => {
              const text = document.body.innerText;
              return text.includes("BeforeTool BeforeOptions BeforeDone") && text.includes("CustomOptA");
            }""")
            assert order_ok is True, "Non-text SSE events did not flush pending text in exact event order"

            # Test stopGenerating flushes buffered text immediately
            textarea.fill("abort test")
            textarea.press("Enter")
            page.wait_for_function("window.__SSE_CONTROLLERS__.length >= 3", timeout=5000)
            page.wait_for_timeout(100)
            page.evaluate("""() => {
              const ctrl = window.__SSE_CONTROLLERS__[window.__SSE_CONTROLLERS__.length - 1];
              ctrl.sendEvent({ type: "text", text: "FlushedOnAbort1 " });
              ctrl.sendEvent({ type: "text", text: "FlushedOnAbort2" });
            }""")
            page.locator("button[aria-label='Stop']").click()
            page.wait_for_timeout(100)
            abort_flushed = page.evaluate("() => document.body.innerText.includes('FlushedOnAbort1 FlushedOnAbort2')")
            assert abort_flushed is True, "stopGenerating did not flush pending buffered text"

            # =================================================================
            # TEST 4: Hidden tab (active=false) pauses flushes & restores scroll
            # =================================================================
            # Scroll up in thread so savedScrollRef is non-zero and not near bottom
            saved_scroll = page.evaluate("""() => {
              const scroller = document.querySelector('main div.overflow-y-auto.overscroll-contain');
              if (!scroller) return -1;
              scroller.scrollTop = 240;
              scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
              return scroller.scrollTop;
            }""")
            page.wait_for_timeout(100)

            textarea.fill("hidden tab stream test")
            textarea.press("Enter")
            page.wait_for_function("window.__SSE_CONTROLLERS__.length >= 4", timeout=5000)
            page.wait_for_timeout(100)

            # Scroll up again after send (send sets followRef=true)
            saved_scroll = page.evaluate("""() => {
              const scroller = document.querySelector('main div.overflow-y-auto.overscroll-contain');
              if (!scroller) return -1;
              scroller.scrollTop = 260;
              scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
              return scroller.scrollTop;
            }""")
            page.wait_for_timeout(100)

            # Switch to Requests tab
            textarea.blur()
            page.wait_for_timeout(100)
            page.locator("a[href$='/requests']:visible").first.click()
            page.wait_for_timeout(250)

            page.evaluate("window.__PROFILER__.reset()")
            hidden_tokens = "".join(f"hid{i} " for i in range(100))
            page.evaluate("""async () => {
              const ctrl = window.__SSE_CONTROLLERS__[window.__SSE_CONTROLLERS__.length - 1];
              for (let i = 0; i < 100; i++) {
                ctrl.sendEvent({ type: "text", text: `hid${i} ` });
                if (i % 20 === 19) {
                  await new Promise((r) => setTimeout(r, 1));
                }
              }
            }""")
            page.wait_for_timeout(150)
            hidden_prof = page.evaluate("window.__PROFILER__.get()")

            assert hidden_prof["counts"].get("ChatPage", 0) == 0, f"Hidden ChatPage rendered while active=false: {hidden_prof['counts']}"
            assert hidden_prof["counts"].get("MessageBubble:latest", 0) == 0, f"Hidden MessageBubble rendered while active=false: {hidden_prof['counts']}"
            assert hidden_prof["counts"].get("MessageBubble:historical", 0) == 0, f"Hidden historical MessageBubble rendered while active=false: {hidden_prof['counts']}"

            # Switch back to Chat tab
            page.locator("nav a:visible").first.click()
            page.wait_for_timeout(200)
            has_hidden_text = page.evaluate(
                "(expected) => document.body.innerText.includes(expected.trim())",
                hidden_tokens,
            )
            restored_scroll = page.evaluate("""() => {
              const scroller = document.querySelector('main div.overflow-y-auto.overscroll-contain');
              return scroller ? scroller.scrollTop : -1;
            }""")
            assert has_hidden_text is True, "Returning to Chat tab did not display buffered streamed content"
            assert abs(restored_scroll - saved_scroll) <= 5, f"Scroll position not restored: expected ~{saved_scroll}, got {restored_scroll}"

            # Finish final stream cleanly
            page.evaluate("""() => {
              const ctrl = window.__SSE_CONTROLLERS__[window.__SSE_CONTROLLERS__.length - 1];
              ctrl.sendEvent({ type: "done", conversation_id: 1 });
              ctrl.close();
            }""")

            summary = {
                "status": "PASS",
                "typing_50_chars": {
                    "duration_ms": round(typing_ms, 1),
                    "ChatPage": typing_prof["counts"].get("ChatPage", 0),
                    "ChatComposer": typing_prof["counts"].get("ChatComposer", 0),
                    "MessageBubble_historical": typing_prof["counts"].get("MessageBubble:historical", 0),
                    "MessageBubble_latest": typing_prof["counts"].get("MessageBubble:latest", 0),
                    "ChatHistorySidebar": typing_prof["counts"].get("ChatHistorySidebar", 0),
                    "ChatHistorySheet": typing_prof["counts"].get("ChatHistorySheet", 0),
                    "ChatComposer_avg_ms": round(
                        typing_prof["durations"].get("ChatComposer", 0)
                        / max(1, typing_prof["counts"].get("ChatComposer", 1)),
                        2,
                    ),
                },
                "stream_200_tokens": {
                    "duration_ms": round(stream_ms, 1),
                    "ChatPage": chat_commits_200,
                    "MessageBubble_historical": stream_prof["counts"].get("MessageBubble:historical", 0),
                    "MessageBubble_latest": stream_prof["counts"].get("MessageBubble:latest", 0),
                    "ChatHistorySidebar": stream_prof["counts"].get("ChatHistorySidebar", 0),
                    "ChatHistorySheet": stream_prof["counts"].get("ChatHistorySheet", 0),
                    "ChatPage_avg_ms": round(
                        stream_prof["durations"].get("ChatPage", 0)
                        / max(1, chat_commits_200),
                        2,
                    ),
                    "exactTextRendered": has_expected,
                },
                "hidden_tab_100_tokens": {
                    "ChatPage": hidden_prof["counts"].get("ChatPage", 0),
                    "MessageBubble_latest": hidden_prof["counts"].get("MessageBubble:latest", 0),
                    "MessageBubble_historical": hidden_prof["counts"].get("MessageBubble:historical", 0),
                    "exactTextAfterReturn": has_hidden_text,
                    "savedScroll": saved_scroll,
                    "restoredScroll": restored_scroll,
                },
                "sheet_accessibility": {
                    "rootInertWhileOpen": root_inert_open,
                    "mountedDuringExitAnimation": dialog_during_exit == 1,
                    "unmountedAfter300ms": dialog_after_exit == 0,
                    "focusRestoredOnEscape": focus_restored,
                },
                "other_option_focus": focused_tag == "TEXTAREA",
                "non_text_order_and_abort_flush": order_ok and abort_flushed,
            }
            print(json.dumps(summary, indent=2))
            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=5)


if __name__ == "__main__":
    main()
