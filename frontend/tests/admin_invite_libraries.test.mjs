import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { createServer } from "vite";

const FRONTEND_ROOT = path.resolve(import.meta.dirname, "..");

const server = await createServer({
  root: FRONTEND_ROOT,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

after(async () => {
  await server.close();
});

const { en, el } = await server.ssrLoadModule("./src/i18n.ts");
const { resolvePlexLibrariesError } = await server.ssrLoadModule(
  "./src/utils/adminLocalization.ts",
);

function makeT(dict) {
  return (key, opts) => {
    const parts = String(key).split(".");
    let cur = dict;
    for (const p of parts) {
      if (cur && typeof cur === "object" && p in cur) {
        cur = cur[p];
      } else {
        return opts?.defaultValue ?? key;
      }
    }
    return typeof cur === "string" ? cur : (opts?.defaultValue ?? key);
  };
}

test("resolvePlexLibrariesError maps plex_libraries_failed, service_in_maintenance, and unknown codes in EN and EL", () => {
  const tEn = makeT(en);
  const tEl = makeT(el);

  const failedEn = resolvePlexLibrariesError(
    { error_code: "plex_libraries_failed", detail: "Plex token missing" },
    tEn,
  );
  assert.equal(failedEn.message, en.admin.errors.plex_libraries_failed);
  assert.deepEqual(failedEn.diagnostic, {
    code: "plex_libraries_failed",
    detail: "Plex token missing",
  });

  const maintEn = resolvePlexLibrariesError(
    { error_code: "service_in_maintenance", detail: "plex is paused" },
    tEn,
  );
  assert.equal(maintEn.message, en.admin.errors.service_in_maintenance);

  const maintEl = resolvePlexLibrariesError(
    { error_code: "service_in_maintenance", detail: "plex is paused" },
    tEl,
  );
  assert.equal(maintEl.message, el.admin.errors.service_in_maintenance);

  const unknownEl = resolvePlexLibrariesError(
    { error_code: "unexpected_code", detail: "raw upstream" },
    tEl,
  );
  assert.equal(unknownEl.message, el.admin.errors.plex_libraries_failed);
});

test("Admin.tsx defaults emailConfigured to false, handles library failures, and wires inline retry", () => {
  const adminSrc = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/Admin.tsx"), "utf8");
  const usersTabSrc = fs.readFileSync(
    path.join(FRONTEND_ROOT, "src/pages/admin/UsersTab.tsx"),
    "utf8",
  );

  assert.match(
    adminSrc,
    /initialCache\.libraries\?\.email_configured \?\? false/,
    "Admin.tsx must default emailConfigured to false when cache is empty",
  );
  assert.match(
    adminSrc,
    /resolvePlexLibrariesError/,
    "Admin.tsx must localize partial libraries_error payloads via resolvePlexLibrariesError",
  );
  assert.match(
    adminSrc,
    /api\.plexLibraries\(\{\s*force:\s*true\s*\}\)/,
    "Admin.tsx Retry handler must force-refetch api.plexLibraries({ force: true })",
  );
  assert.match(
    usersTabSrc,
    /libraries\.length > 0 \|\| librariesError/,
    "UserInviteForm must render the libraries block when librariesError is present",
  );
});

test("admin.invite.emailPlaceholder is concise in both EN and EL for 390px mobile viewports", () => {
  assert.equal(en.admin.invite.emailPlaceholder, "Welcome email (optional)");
  assert.ok(
    en.admin.invite.emailPlaceholder.length <= 32,
    `EN emailPlaceholder too long: ${en.admin.invite.emailPlaceholder}`,
  );
  assert.ok(
    el.admin.invite.emailPlaceholder.length <= 32,
    `EL emailPlaceholder too long: ${el.admin.invite.emailPlaceholder}`,
  );
});
