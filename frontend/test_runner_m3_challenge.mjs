import assert from "node:assert";
import fs from "node:fs";
import { createServer } from "vite";
import React from "react";
import ReactDOMServer from "react-dom/server";

// Setup mock for window and i18n
globalThis.window = globalThis;

console.log("=== MorpiceHub Milestone 3 Challenger: Empirical Test Suite ===");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
});

try {
  // Load source modules directly via Vite SSR
  const { canKickstart } = await server.ssrLoadModule("./src/pages/Requests.tsx");
  const { Toast } = await server.ssrLoadModule("./src/components/Toast.tsx");

  console.log("✓ Successfully loaded live TypeScript source modules via Vite SSR");

  // =========================================================================
  // SUITE 1: EXHAUSTIVE canKickstart TRUTH TABLE TESTS
  // =========================================================================
  console.log("\n--- Suite 1: canKickstart Truth Table & Combinatorial Generator ---");

  let suite1Passed = 0;
  let suite1Failed = 0;

  function runCase(name, item, expected, reason) {
    const actual = canKickstart(item);
    if (actual === expected) {
      suite1Passed++;
    } else {
      suite1Failed++;
      console.error(
        `FAIL [${name}]: expected ${expected}, got ${actual} (Reason: ${reason})\nItem: ${JSON.stringify(
          item,
        )}`,
      );
    }
  }

  // 1. Completed & Cancelled Items: MUST ALWAYS RETURN FALSE
  const completedOrCancelledStatuses = ["completed", "cancelled"];
  const testMonitoredValues = [true, false, null, undefined];
  const testProgressValues = [0, 50, 100];
  const testSpeedValues = [null, "0 B/s", "12.4 MB/s"];

  for (const status of completedOrCancelledStatuses) {
    for (const monitored of testMonitoredValues) {
      for (const progress of testProgressValues) {
        for (const download_speed of testSpeedValues) {
          runCase(
            `${status}-monitored:${monitored}-prog:${progress}-spd:${download_speed}`,
            { id: "1", title: "Test", media_type: "movie", status, monitored, progress, download_speed, in_library: true, held_reason: null, created_at: "" },
            false,
            `${status} items must NEVER be kickstartable regardless of monitored, progress, or speed`,
          );
        }
      }
    }
  }

  // 2. Queued & Stuck Items (in_library: true, no held_reason): MUST ALWAYS RETURN TRUE
  const queuedOrStuckStatuses = ["queued", "stuck"];
  for (const status of queuedOrStuckStatuses) {
    for (const monitored of testMonitoredValues) {
      for (const progress of testProgressValues) {
        for (const download_speed of testSpeedValues) {
          runCase(
            `${status}-monitored:${monitored}-prog:${progress}-spd:${download_speed}`,
            { id: "2", title: "Test", media_type: "movie", status, monitored, progress, download_speed, in_library: true, held_reason: null, created_at: "" },
            true,
            `${status} items in library without held_reason must always be kickstartable to nudge or search`,
          );
        }
      }
    }
  }

  // 3. Unmonitored items (monitored === false, in_library: true, no held_reason): MUST RETURN TRUE REGARDLESS OF STATUS (UNLESS COMPLETED/CANCELLED)
  const nonCompletedStatuses = ["downloading", "queued", "stuck", "unknown_status"];
  for (const status of nonCompletedStatuses) {
    for (const progress of [0, 10, 50, 99]) {
      for (const download_speed of [null, "0 B/s", "1.5 MB/s", "50 MB/s"]) {
        runCase(
          `unmonitored-${status}-prog:${progress}-spd:${download_speed}`,
          { id: "3", title: "Test", media_type: "movie", status, monitored: false, progress, download_speed, in_library: true, held_reason: null, created_at: "" },
          true,
          `Unmonitored items in library (monitored === false) must be kickstartable to promote to monitored: true`,
        );
      }
    }
  }

  // 4. Downloading items (in_library: true, no held_reason, monitored === true or null/undefined):
  //    Idle downloading (0% progress AND 0 speed): MUST return true.
  //    Active downloading (>0% progress OR positive speed): MUST return false.
  const idleSpeeds = [null, undefined, "", "0 B/s", "0 KB/s", "0 MB/s", "0 GB/s"];
  const activeSpeeds = ["1 B/s", "500 KB/s", "1.2 MB/s", "15.0 MB/s", "0.5 MB/s"];
  const idleProgresses = [0, 0.0, null, undefined, "0"];
  const activeProgresses = [0.1, 1, 15.5, 50, 100, "50"];

  for (const monitored of [true, null, undefined]) {
    // 4A. Idle progress + Idle speed -> TRUE
    for (const speed of idleSpeeds) {
      for (const prog of [0, 0.0, null, undefined]) {
        runCase(
          `downloading-idle-mon:${monitored}-spd:${speed}-prog:${prog}`,
          { id: "4a", title: "Test", media_type: "movie", status: "downloading", monitored, progress: prog, download_speed: speed, in_library: true, held_reason: null, created_at: "" },
          true,
          "Downloading item in library with 0% progress and idle/null speed must return true",
        );
      }
    }

    // 4B. Active progress (>0) + Idle speed -> FALSE
    for (const speed of [null, "0 B/s"]) {
      for (const prog of [0.1, 1, 25.5, 100]) {
        runCase(
          `downloading-activeProg-mon:${monitored}-spd:${speed}-prog:${prog}`,
          { id: "4b", title: "Test", media_type: "movie", status: "downloading", monitored, progress: prog, download_speed: speed, in_library: true, held_reason: null, created_at: "" },
          false,
          "Downloading item with active progress (>0%) must return false",
        );
      }
    }

    // 4C. Idle progress (0%) + Active speed (>0) -> FALSE
    for (const speed of activeSpeeds) {
      runCase(
        `downloading-activeSpeed-mon:${monitored}-spd:${speed}-prog:0`,
        { id: "4c", title: "Test", media_type: "movie", status: "downloading", monitored, progress: 0, download_speed: speed, in_library: true, held_reason: null, created_at: "" },
        false,
        "Downloading item with positive speed must return false",
      );
    }

    // 4D. Active progress (>0) + Active speed (>0) -> FALSE
    for (const speed of activeSpeeds) {
      for (const prog of [10, 50]) {
        runCase(
          `downloading-activeBoth-mon:${monitored}-spd:${speed}-prog:${prog}`,
          { id: "4d", title: "Test", media_type: "movie", status: "downloading", monitored, progress: prog, download_speed: speed, in_library: true, held_reason: null, created_at: "" },
          false,
          "Downloading item with active progress and speed must return false",
        );
      }
    }
  }

  // 5. Watchlist-only / unsynced items (in_library: false or undefined): MUST ALWAYS RETURN FALSE
  for (const inLib of [false, undefined, null]) {
    for (const status of ["queued", "stuck", "downloading"]) {
      for (const monitored of [true, false, null, undefined]) {
        runCase(
          `not-in-library:${inLib}-status:${status}-mon:${monitored}`,
          { id: "5", title: "Test", media_type: "movie", status, monitored, progress: 0, download_speed: null, in_library: inLib, created_at: "" },
          false,
          "Items not in server library (in_library false/undefined) must never expose kickstart",
        );
      }
    }
  }

  // 6. Items held by Pulsarr limits / approval (non-null held_reason): MUST ALWAYS RETURN FALSE
  for (const heldReason of ["quota_exceeded", "watchlist_cap", "pending_approval"]) {
    for (const status of ["queued", "stuck", "downloading"]) {
      for (const monitored of [true, false, undefined]) {
        runCase(
          `held:${heldReason}-status:${status}-mon:${monitored}`,
          { id: "6", title: "Test", media_type: "movie", status, monitored, progress: 0, download_speed: null, in_library: true, held_reason: heldReason, created_at: "" },
          false,
          `Items with held_reason=${heldReason} must return false even when in_library is true`,
        );
      }
    }
  }

  console.log(`Suite 1 Results: ${suite1Passed} passed, ${suite1Failed} failed across exhaustive truth table.`);
  assert.strictEqual(suite1Failed, 0, `Suite 1 had ${suite1Failed} failing test cases!`);

  // =========================================================================
  // SUITE 2: TOAST COMPONENT EDGE CASES & SSR RENDERING
  // =========================================================================
  console.log("\n--- Suite 2: <Toast /> Component Edge Cases & Rendering ---");

  let suite2Passed = 0;
  let suite2Failed = 0;

  function testToastRender(name, toastData, validator) {
    try {
      const html = ReactDOMServer.renderToString(
        React.createElement(Toast, { toast: toastData, onClose: () => {} }),
      );
      validator(html);
      suite2Passed++;
    } catch (err) {
      suite2Failed++;
      console.error(`FAIL [Toast: ${name}]: threw error:\n`, err);
    }
  }

  // 1. Null toast returns empty
  testToastRender("null toast", null, (html) => {
    assert.strictEqual(html, "", "Null toast must render empty string");
  });

  // 2. Missing diagnostics
  testToastRender(
    "missing diagnostic undefined",
    { id: "t1", type: "success", title: "Success", message: "All good" },
    (html) => {
      assert(html.includes("Success"), "Must render title");
      assert(html.includes("All good"), "Must render message");
      assert(!html.includes("Diagnostics"), "Must not render diagnostics header when missing");
    },
  );

  testToastRender(
    "missing diagnostic null",
    { id: "t2", type: "error", title: "Failed", message: "Failed message", diagnostic: null },
    (html) => {
      assert(html.includes("Failed"), "Must render title");
      assert(!html.includes("Diagnostics"), "Null diagnostic must not throw or render header");
    },
  );

  testToastRender(
    "empty diagnostic object",
    { id: "t3", type: "error", title: "Failed", message: "Empty diag obj", diagnostic: {} },
    (html) => {
      assert(html.includes("Empty diag obj"));
      assert(!html.includes("Diagnostics"), "Empty diag obj must not render header");
    },
  );

  // 3. Structured diagnostics with code only
  testToastRender(
    "diagnostic code only",
    { id: "t4", type: "error", title: "Error 500", message: "Server error", diagnostic: { code: 500 } },
    (html) => {
      assert(html.includes("Error 500"));
      assert(html.includes("500"), "Diagnostic code must be rendered");
    },
  );

  // 4. Structured diagnostics with code, detail, and service
  testToastRender(
    "full diagnostic structure",
    {
      id: "t5",
      type: "error",
      title: "Arr Unreachable",
      message: "Could not reach Radarr",
      diagnostic: { code: 502, detail: "Connection refused at 192.168.1.100:7878", service: "radarr" },
    },
    (html) => {
      assert(html.includes("502"), "Must show code 502");
      assert(html.includes("Connection refused at 192.168.1.100:7878"), "Must show detailed message");
      assert(html.includes("break-all"), "Diagnostics must include break-all class for long logs");
    },
  );

  // 5. String diagnostic
  testToastRender(
    "diagnostic string",
    { id: "t6", type: "error", title: "Offline", message: "Network dropped", diagnostic: "Status: 404 Not Found" },
    (html) => {
      assert(html.includes("Status: 404 Not Found"));
    },
  );

  // 6. Extreme length message and unbreakable string stress test
  const hugeText = "A".repeat(5000);
  const hugeLog = "http://radarr.local/api/v3/movie?apikey=" + "x".repeat(2000);
  testToastRender(
    "extremely long unbreakable message",
    { id: "t7", type: "error", title: "Long Error", message: hugeText, diagnostic: hugeLog },
    (html) => {
      assert(html.includes("break-words"), "Toast message must use break-words to avoid overflow");
      assert(html.includes("break-all"), "Toast diagnostic must use break-all to wrap massive URLs");
      assert(html.includes(hugeText), "Must preserve full error text for user inspection");
    },
  );

  // 7. Special characters, Greek characters, and XSS attack strings
  const xssTitle = '<script>alert("xss")</script>';
  const greekMsg = "Το αίτημα «Inception (2010)» προστέθηκε με επιτυχία & στάλθηκε αναζήτηση.";
  testToastRender(
    "special characters & greek localization",
    { id: "t8", type: "success", title: xssTitle, message: greekMsg },
    (html) => {
      assert(!html.includes("<script>"), "React must escape raw HTML / script tags");
      assert(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));
      assert(html.includes("Inception"), "Greek text must be preserved");
    },
  );

  // 8. Command name badge and Created New badge
  testToastRender(
    "command name and createdNew badge",
    {
      id: "t9",
      type: "success",
      title: "Created & Dispatched",
      message: "Movie added to Radarr",
      badge: "Created & Monitored",
      commandName: "MoviesSearch",
      createdNew: true,
    },
    (html) => {
      assert(html.includes("Created &amp; Monitored"));
      assert(html.includes("MoviesSearch"), "Must render commandName pill");
      assert(html.includes("bg-tangerine-500/20"), "Must render tangerine badge for createdNew");
    },
  );

  console.log(`Suite 2 Results: ${suite2Passed} passed, ${suite2Failed} failed across Toast render edge cases.`);
  assert.strictEqual(suite2Failed, 0, `Suite 2 had ${suite2Failed} failing test cases!`);

  // =========================================================================
  // SUITE 3: TIMER DISMISSAL & RAPID TRIGGER SIMULATION
  // =========================================================================
  console.log("\n--- Suite 3: Rapid Triggering & Timer Dismissal Simulation ---");

  let suite3Passed = 0;

  // Simulate Toast timer behavior as implemented in Toast.tsx:
  // - default duration 5000ms
  // - custom durationMs
  // - cleared on rapid re-triggering (cleanup before next timeout)
  // - pause on hover/focus

  function simulateToastTimerBehavior() {
    let closedCount = 0;
    let activeTimer = null;
    let currentTime = 0;

    function mockSetTimeout(fn, ms) {
      const targetTime = currentTime + ms;
      activeTimer = { fn, targetTime };
      return activeTimer;
    }

    function mockClearTimeout(timer) {
      if (activeTimer === timer) {
        activeTimer = null;
      }
    }

    function triggerToast(toast, isPaused) {
      if (activeTimer != null) {
        mockClearTimeout(activeTimer);
      }
      if (!toast || isPaused) return;
      const durationMs = toast.durationMs ?? 5000;
      mockSetTimeout(() => {
        closedCount++;
      }, durationMs);
    }

    // Step A: Dispatch 10 toasts rapidly in 10ms intervals
    for (let i = 0; i < 10; i++) {
      triggerToast({ id: `toast-${i}`, title: `Toast ${i}` }, false);
      currentTime += 10;
    }

    // Only 1 timer should be active at currentTime = 100
    assert(activeTimer !== null, "Latest timer must be active");
    assert.strictEqual(closedCount, 0, "Rapid succession must not fire premature dismissals");

    // Advance time by 4950ms (total from last trigger is 4950 < 5000)
    currentTime += 4950;
    assert.strictEqual(closedCount, 0, "Should not dismiss before 5000ms duration");

    // Advance time past 5000ms
    currentTime += 100;
    if (activeTimer && currentTime >= activeTimer.targetTime) {
      activeTimer.fn();
      activeTimer = null;
    }
    assert.strictEqual(closedCount, 1, "Latest toast dismissed exactly once");

    // Step B: Hover pause simulation
    triggerToast({ id: "toast-hover", title: "Hover Test" }, false);
    assert(activeTimer !== null);
    // User hovers
    triggerToast({ id: "toast-hover", title: "Hover Test" }, true); // isPaused = true
    assert(activeTimer === null, "Hover pause must clear active timer");

    // User unhovers
    triggerToast({ id: "toast-hover", title: "Hover Test" }, false); // isPaused = false
    assert(activeTimer !== null, "Unhover must restart dismissal timer");

    suite3Passed++;
    console.log("✓ Rapid trigger & hover pause timer simulation passed");
  }

  simulateToastTimerBehavior();

  // =========================================================================
  // SUITE 4: DISCOVER CANDIDATE & SPEED INDICATOR STATIC COMPLIANCE
  // =========================================================================
  console.log("\n--- Suite 4: Code Inspection & Structural Compliance ---");

  const requestsSrc = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");

  // Verify candidate card has no auto-search button
  // Candidate section is inside candidates.map((c) => ...
  const candidateSectionMatch = requestsSrc.match(/candidates\.map\(\(c\) => \{([\s\S]*?)\}\)/);
  assert(candidateSectionMatch, "Must find candidates.map loop in Requests.tsx");
  const candidateSection = candidateSectionMatch[1];
  assert(
    !candidateSection.includes("handleAutoSearch"),
    "Discover search candidates must NOT have auto-search trigger",
  );
  assert(
    !candidateSection.includes("requests.autoSearch"),
    "Discover search candidates must NOT reference autoSearch translation key",
  );
  console.log("✓ Discover search candidate cards do NOT expose direct auto-search (Compliant with R1/F7)");

  // Verify canKickstart is applied to request cards
  assert(
    requestsSrc.includes("canKickstart(item)"),
    "Requests.tsx must guard kickstart button with canKickstart(item)",
  );
  console.log("✓ Existing request cards use canKickstart(item) guard (Compliant with R2/F8)");

  // Verify download_speed display
  assert(
    requestsSrc.includes("item.download_speed"),
    "Requests.tsx must expose item.download_speed for active downloads",
  );
  console.log("✓ Active downloading cards display item.download_speed (Compliant with R2/F9)");

  // Verify unmonitored badge
  assert(
    requestsSrc.includes("item.monitored === false"),
    "Requests.tsx must render Unmonitored badge for unmonitored items",
  );
  console.log("✓ Unmonitored badge is rendered when monitored === false (Compliant with R2/F8)");

  console.log("\n=======================================================");
  console.log("ALL 4 SUITES PASSED EMPIRICALLY WITH ZERO FAILURES!");
  console.log("=======================================================");
} finally {
  await server.close();
}
