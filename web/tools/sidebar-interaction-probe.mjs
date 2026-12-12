// A new session appears immediately. Project sections below it move smoothly
// from their old positions instead of jumping, unless reduced motion is on.
import assert from "node:assert/strict";
import { createServer } from "vite";
import { resolve } from "node:path";
import { browser as getBrowser } from "./browser.mjs";

const WEB = resolve(import.meta.dirname, "..");
const server = await createServer({ root: WEB, base: "/", server: { host: "127.0.0.1", port: 0 } });
await server.listen();
const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
let browser;
try {
  ({ browser } = await getBrowser());
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/sidebar-interaction", route => route.fulfill({
    contentType: "text/html",
    body: "<!doctype html><html><body><div data-workspace><aside id=sidebar></aside></div></body></html>",
  }));
  await page.goto(`${origin}/sidebar-interaction`, { waitUntil: "domcontentloaded" });
  await page.evaluate(async () => {
    await import("/src/styles/app.css");
    const { SidebarModel } = await import("/src/panels/sidebar/sidebar.ts");
    const { Sidebar } = await import("/src/panels/sidebar/sidebar-dom.ts");
    const projects = [
      { id: "proj-1", name: "piano", canonical_path: "/workspace/piano", last_used_at: "t" },
      { id: "proj-2", name: "deck", canonical_path: "/workspace/deck", last_used_at: "t" },
      { id: "proj-3", name: "zeta", canonical_path: "/workspace/zeta", last_used_at: "t" },
    ];
    const session = (id, projectID) => ({
      id, project_id: projectID, provider: "claude", display_name: id,
      status: "running", generation: 1, created_at: "t", updated_at: "t",
      recovery_capability: "none", recovery_state: "unavailable", presentation_state: "running",
    });
    const serverSessions = {
      "proj-1": [session("worker-3", "proj-1"), session("worker-2", "proj-1")],
      "proj-2": [session("kimi", "proj-2")],
      "proj-3": [session("zeta-kimi", "proj-3")],
    };
    const api = {
      listGitIdentities: async () => ({ profiles: [], default_profile_id: "" }),
      listProjects: async () => projects,
      listSessions: async projectID => serverSessions[projectID] ?? [],
      listProviders: async () => ["claude"],
      getLayout: async () => null,
      listClones: async () => [],
    };
    serverSessions["proj-1"].push({
      ...session("worker-recovery", "proj-1"),
      status: "exited", presentation_state: "ended",
    });
    const model = new SidebarModel(api);
    await model.refresh();
    const sidebar = new Sidebar(document.querySelector("#sidebar"), model);
    window.__interaction = { model, sidebar, serverSessions, session };
  });

  const thirdRow = page.locator('[data-project="proj-3"]');
  const thirdToggle = page.locator('[data-project-toggle="proj-3"]');
  const initialY = (await thirdToggle.boundingBox()).y;
  await page.locator('[data-project-toggle="proj-2"]').hover();
  const moved = await page.evaluate(async () => {
    const state = window.__interaction;
    state.serverSessions["proj-1"].push(state.session("worker-1", "proj-1"));
    await state.sidebar.refresh();
    const row = document.querySelector('[data-project="proj-3"]');
    return {
      y: row.querySelector("[data-project-toggle]").getBoundingClientRect().y,
      animations: row.getAnimations().map(animation => ({
        duration: animation.effect.getTiming().duration,
        frames: animation.effect.getKeyframes().map(frame => frame.transform),
      })),
    };
  });
  await page.locator('[data-session="worker-1"]').waitFor();
  assert.equal(moved.y, initialY, "the first animation frame holds the previous project position");
  assert.equal(moved.animations.length, 1, "the displaced project row gets one layout animation");
  assert.equal(moved.animations[0].duration, 140);
  assert.match(moved.animations[0].frames[0], /^translateY\(-?\d+(?:\.\d+)?px\)$/, "the animation starts at the previous project position");
  assert.equal(moved.animations[0].frames[1], "translateY(0px)", "and settles at the new position");
  const rapid = await page.evaluate(async () => {
    const state = window.__interaction;
    const recovering = state.serverSessions["proj-1"].find(session => session.id === "worker-recovery");
    recovering.status = "running";
    recovering.presentation_state = "running";
    await state.sidebar.refresh();
    const row = document.querySelector('[data-project="proj-3"]');
    return {
      recovered: document.querySelector('[data-session="worker-recovery"]') !== null,
      animations: row.getAnimations().map(animation => ({
        playState: animation.playState,
        frames: animation.effect.getKeyframes().map(frame => frame.transform),
      })),
    };
  });
  assert.equal(rapid.recovered, true, "an ended session returning to running renders immediately");
  assert.equal(rapid.animations.length, 1, "an overlapping refresh replaces the in-flight animation");
  assert.equal(rapid.animations[0].playState, "running");
  assert.equal(rapid.animations[0].frames[1], "translateY(0px)");
  console.log("ok: recovery is immediate and overlapping refreshes keep one animation");
  await page.waitForTimeout(180);
  assert.ok((await thirdToggle.boundingBox()).y > initialY, "the row is visible at its expanded position after the animation");
  console.log("ok: a new session is immediate and downstream rows animate instead of jumping");

  await page.emulateMedia({ reducedMotion: "reduce" });
  const reduced = await page.evaluate(async () => {
    const state = window.__interaction;
    state.serverSessions["proj-1"].push(state.session("worker-0", "proj-1"));
    await state.sidebar.refresh();
    return document.querySelector('[data-project="proj-3"]').getAnimations().length;
  });
  await page.locator('[data-session="worker-0"]').waitFor();
  assert.equal(reduced, 0, "reduced motion disables the layout animation");
  console.log("ok: reduced motion keeps the update immediate without animation");

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(async () => {
    const state = window.__interaction;
    state.serverSessions["proj-1"].push(state.session("worker-next", "proj-1"));
    await state.sidebar.refresh();
    state.sidebar.dispose();
  });
  await page.waitForTimeout(50);
  assert.equal(await thirdRow.evaluate(row => row.getAnimations().length), 0, "disposal cancels the in-flight animation");
  assert.deepEqual(errors, [], "no page errors");
  console.log("sidebar layout motion: all assertions passed");
  await context.close();
} finally {
  await browser?.close();
  await server.close();
}
