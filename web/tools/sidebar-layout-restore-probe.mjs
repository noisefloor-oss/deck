// Saved expansion and project order belong to the first real rows, never to
// a later layout repaint that moves the sidebar under the user.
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

  async function scenario(mode) {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/layout-restore", route => route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><html><body><div data-workspace><aside id=sidebar></aside></div></body></html>",
    }));
    await page.goto(`${origin}/layout-restore`, { waitUntil: "domcontentloaded" });
    await page.evaluate(async (mode) => {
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
      const saved = { expanded: ["proj-2"], projects: ["proj-1", "proj-3", "proj-2"], sessions: {}, colors: { "proj-2": "crimson" } };
      const api = {
        listGitIdentities: async () => ({ profiles: [], default_profile_id: "" }),
        listProjects: async () => projects,
        listSessions: async projectID => [session(`session-${projectID}`, projectID)],
        listProviders: async () => ["claude"],
        listClones: async () => mode === "delayed" ? [{
          id: "clone-failed", url: "https://example.invalid/clone", destination: "/workspace/clone",
          name: "clone-failed", status: "failed", percent: 100, partial_bytes: 0,
          started_at: "t", updated_at: "t",
        }] : [],
        getLayout: () => {
          if (mode === "error") return Promise.reject(new Error("layout unavailable"));
          if (mode === "null") return Promise.resolve(null);
          return new Promise(resolve => {
            window.__releaseLayout = () => resolve(saved);
          });
        },
      };
      const model = new SidebarModel(api);
      await model.refresh();
      window.__sidebar = new Sidebar(document.querySelector("#sidebar"), model);
    }, mode);

    if (mode === "delayed") {
      await page.evaluate(() => window.__sidebar.refresh());
      assert.equal(await page.locator("[data-project]").count(), 0, "a delayed layout renders no project rows");
      assert.equal(await page.locator("[data-clone-row]").count(), 0, "a listed clone cannot bypass the layout gate");
      assert.ok(await page.locator("[data-loading-band]").count() > 0, "loading bands hold the initial shape");
      await page.evaluate(() => window.__releaseLayout());
    }
    await page.locator("[data-project]").first().waitFor();
    if (mode === "delayed") {
      assert.equal(await page.locator("[data-clone-row]").count(), 1, "the listed clone returns after the layout resolves");
    }
    const state = await page.evaluate(() => ({
      order: [...document.querySelectorAll("[data-project]")].map(row => row.getAttribute("data-project")),
      expanded: [...document.querySelectorAll("[data-project-toggle]")].filter(toggle => toggle.getAttribute("aria-expanded") === "true").map(toggle => toggle.getAttribute("data-project-toggle")),
      animations: [...document.querySelectorAll("[data-project]")].flatMap(row => row.getAnimations().length),
    }));
    if (mode === "delayed") {
      assert.deepEqual(state.order, ["proj-1", "proj-3", "proj-2"], "the first real rows already use saved project order");
      assert.deepEqual(state.expanded, ["proj-2"], "the first real rows already use saved expansion");
      assert.match(await page.locator('[data-project="proj-2"] [data-project-toggle]').innerHTML(), /color:var\(--color-mark-crimson\)/, "the saved project color is restored in the first real rows");
    } else {
      assert.deepEqual(state.order, ["proj-2", "proj-1", "proj-3"], "the fallback uses alphabetical order");
      assert.deepEqual(state.expanded, ["proj-1"], "the fallback expands only the model's first project");
    }
    assert.equal(state.animations.reduce((total, count) => total + count, 0), 0, "no layout animation is needed to hide a late restore");
    const before = JSON.stringify(state.order);
    await page.evaluate(() => window.__sidebar.refresh());
    assert.equal(JSON.stringify(await page.locator("[data-project]").evaluateAll(rows => rows.map(row => row.getAttribute("data-project")))), before, "a refresh does not reorder projects");
    assert.deepEqual(errors, [], `${mode}: no page errors`);
    await page.close();
  }

  await scenario("delayed");
  console.log("ok: saved order and expansion are present in the first real rows");
  await scenario("error");
  console.log("ok: a failed layout read falls back without a late reorder");
  await scenario("null");
  console.log("ok: no saved layout also keeps the default order stable");
  console.log("sidebar layout restore: all assertions passed");
  await context.close();
} finally {
  await browser?.close();
  await server.close();
}
