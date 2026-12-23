import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

// Load the TS/TSX sources through Vite so plain `node --test` can run this file.
const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const { guidesIndex, getGuideIndexById, loadGuideContent } = await server.ssrLoadModule(
  "./src/data/guidesIndex.ts",
);

const sceneModules = {
  "playback-quality": (
    await server.ssrLoadModule("./src/components/plexMockups/playbackQualityScenes.tsx")
  ).default,
  subtitles: (await server.ssrLoadModule("./src/components/plexMockups/subtitlesScenes.tsx"))
    .default,
  "pin-libraries": (
    await server.ssrLoadModule("./src/components/plexMockups/pinLibrariesScenes.tsx")
  ).default,
  "getting-started": (
    await server.ssrLoadModule("./src/components/plexMockups/gettingStartedScenes.tsx")
  ).default,
  "request-content": (
    await server.ssrLoadModule("./src/components/plexMockups/requestContentScenes.tsx")
  ).default,
};

test.after(() => server.close());

const EXPECTED_GUIDE_IDS = [
  "playback-quality",
  "subtitles",
  "pin-libraries",
  "getting-started",
  "request-content",
];

const ALL_29_SCENES = [
  "tv-quality-1",
  "tv-quality-2",
  "tv-quality-3",
  "appletv-quality-1",
  "appletv-quality-2",
  "mobile-quality-1",
  "mobile-quality-2",
  "web-quality-1",
  "web-quality-2",
  "tv-subtitles-1",
  "tv-subtitles-2",
  "tv-subtitles-3",
  "mobile-subtitles-1",
  "mobile-subtitles-2",
  "mobile-subtitles-3",
  "web-subtitles-1",
  "web-subtitles-2",
  "tv-pin-1",
  "tv-pin-2",
  "tv-pin-3",
  "mobile-pin-1",
  "mobile-pin-2",
  "web-pin-1",
  "invite-1",
  "invite-2",
  "invite-3",
  "watchlist-1",
  "watchlist-2",
  "assistant-request-1",
];

test("guidesIndex exposes all 5 guides and 13 platform configurations", () => {
  assert.deepEqual(
    guidesIndex.map((g) => g.id),
    EXPECTED_GUIDE_IDS,
  );

  const totalPlatforms = guidesIndex.reduce((sum, g) => sum + g.platforms.length, 0);
  assert.equal(totalPlatforms, 13);

  for (const guide of guidesIndex) {
    assert.equal(getGuideIndexById(guide.id)?.id, guide.id);
    assert.ok(guide.title.el.length > 0);
    assert.ok(guide.title.en.length > 0);
    assert.ok(guide.subtitle.el.length > 0);
    assert.ok(guide.subtitle.en.length > 0);
    for (const platform of guide.platforms) {
      assert.ok(platform.name.el.trim().length > 0);
      assert.ok(platform.name.en.trim().length > 0);
      assert.ok(platform.stepCount > 0);
      if (guide.platforms.length > 1) {
        assert.ok(
          platform.shortName?.el && platform.shortName.el.trim().length > 0,
          `${guide.id}/${platform.id} missing non-empty shortName.el`,
        );
        assert.ok(
          platform.shortName?.en && platform.shortName.en.trim().length > 0,
          `${guide.id}/${platform.id} missing non-empty shortName.en`,
        );
      }
    }
  }

  assert.equal(getGuideIndexById("non-existent-guide"), undefined);
});

test("loadGuideContent resolves all 5 guides and 13 platforms in both el and en locales", async () => {
  const referencedScenes = new Map();

  for (const lang of ["el", "en"]) {
    for (const guideIndex of guidesIndex) {
      const content = await loadGuideContent(guideIndex.id, lang);
      assert.equal(content.id, guideIndex.id);
      assert.equal(content.lang, lang);
      assert.ok(content.summary.trim().length > 0, `${guideIndex.id}.${lang} missing summary`);
      assert.ok(
        content.whyItHappens.trim().length > 0,
        `${guideIndex.id}.${lang} missing whyItHappens`,
      );
      assert.equal(
        content.platforms.length,
        guideIndex.platforms.length,
        `${guideIndex.id}.${lang} platform count mismatch`,
      );

      for (const platformIndex of guideIndex.platforms) {
        const platformContent = content.platforms.find((p) => p.id === platformIndex.id);
        assert.ok(platformContent, `Missing platform ${platformIndex.id} in ${guideIndex.id}.${lang}`);
        assert.equal(
          platformContent.steps.length,
          platformIndex.stepCount,
          `${guideIndex.id}/${platformIndex.id}.${lang} stepCount mismatch`,
        );

        for (const step of platformContent.steps) {
          assert.ok(step.action.trim().length > 0);
          assert.ok(Array.isArray(step.details) && step.details.length > 0);
          for (const detail of step.details) {
            assert.ok(detail.trim().length > 0);
          }
          assert.ok(
            sceneModules[guideIndex.id],
            `Missing scene module for guide ${guideIndex.id} (scene ${step.scene})`,
          );
          if (referencedScenes.has(step.scene)) {
            assert.equal(
              referencedScenes.get(step.scene),
              guideIndex.id,
              `Scene ${step.scene} should consistently belong to group ${guideIndex.id}`,
            );
          } else {
            referencedScenes.set(step.scene, guideIndex.id);
          }
        }
      }
    }
  }

  assert.equal(referencedScenes.size, 29);
  for (const scene of ALL_29_SCENES) {
    assert.ok(referencedScenes.has(scene), `Scene ${scene} was not referenced by any guide step`);
  }
});

test("all 29 PlexMockup scenes render non-empty markup in both el and en locales", async () => {
  assert.equal(ALL_29_SCENES.length, 29);

  const sceneToGroup = new Map();
  for (const guideIndex of guidesIndex) {
    const content = await loadGuideContent(guideIndex.id, "en");
    for (const platform of content.platforms) {
      for (const step of platform.steps) {
        sceneToGroup.set(step.scene, guideIndex.id);
      }
    }
  }

  for (const scene of ALL_29_SCENES) {
    const group = sceneToGroup.get(scene);
    const SceneComponent = sceneModules[group];
    assert.ok(SceneComponent, `Missing scene module for group ${group} (scene ${scene})`);

    for (const lang of ["el", "en"]) {
      const html = renderToStaticMarkup(React.createElement(SceneComponent, { scene, lang }));
      assert.ok(html.length > 50, `Scene ${scene} (${lang}) rendered unexpectedly empty HTML`);
    }
  }
});
