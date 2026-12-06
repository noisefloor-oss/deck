// Direct warm-refresh measurement for the task board. Vite serves the real
// panel source; Chromium drives the same TaskmasterPanel.refresh() path that
// replaced every card in the original profile.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createServer } from "vite";
import { browser as connectBrowser } from "./browser.mjs";

const WEB = resolve(import.meta.dirname, "..");
const stallMS = Number(process.env.NOISEDECK_REFRESH_STALL_MS ?? 0);
const vite = await createServer({
  root: WEB,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
});
await vite.listen();
const address = vite.httpServer.address();
assert.ok(address !== null && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;

let browser;
const pageErrors = [];
try {
  const { browser: connected, via } = await connectBrowser();
  browser = connected;
  console.log(`browser: ${via}`);
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript((value) => { window.__taskRefreshStallMS = value; }, stallMS);
  await page.route(`${origin}/__task-refresh-probe`, (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html>
      <html data-theme="dark">
        <head><meta charset="utf-8"><link rel="stylesheet" href="/src/styles/fonts/free.css"></head>
        <body>
          <div data-workspace style="display:flex;height:100vh">
            <div data-region="modals" class="pointer-events-none fixed inset-0 z-60"></div>
            <div data-region="tasks" data-open="true" aria-hidden="false" style="display:flex;flex:1;min-height:0">
              <div id="board" data-region="tasks-body" class="flex min-h-0 flex-1 flex-col overflow-hidden"></div>
            </div>
          </div>
          <script type="module">
            import "/src/styles/app.css";
            import { TaskmasterPanel } from "/src/panels/taskmaster/taskmaster-panel-dom.ts";
            import { TaskmasterPanelModel } from "/src/panels/taskmaster/taskmaster-panel.ts";

            const workload = Array.from({ length: 1000 }, (_, index) => {
              const id = index + 1;
              const status = ["pending", "in-progress", "done"][index % 3];
              return {
                id,
                title: \`Refresh workload task \${id} with a two-line title that keeps the production card anatomy representative\`,
                status,
                priority: ["high", "medium", "low", null][index % 4],
                dependencies: index > 0 && index % 10 === 0 ? [index] : [],
                ...(status === "in-progress" && index % 20 === 0 ? { subtasks_done: 1, subtasks_total: 4 } : {}),
              };
            });
            const api = {
              getTaskmasterInfo: async () => ({ path: "/probe", config_path: "c", tasks_path: "t", docs_path: "d" }),
              listTaskmasterTasks: async () => ({ master: { tasks: workload } }),
              listTaskmasterPRDs: async () => [],
              getTaskmasterTask: async (_project, id) => {
                const task = workload.find((candidate) => String(candidate.id) === id);
                if (task === undefined) throw new Error("missing probe task");
                return task;
              },
            };
            const model = new TaskmasterPanelModel(api, "probe");
            const panel = new TaskmasterPanel(document.querySelector("#board"), model);
            window.__taskRefreshProbe = { panel, workload, ready: false };
            await panel.refresh();
            window.__taskRefreshProbe.ready = true;
          </script>
        </body>
      </html>`,
  }));
  await page.goto(`${origin}/__task-refresh-probe`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => window.__taskRefreshProbe?.ready === true);
  const board = page.locator("[data-tm-board]");
  const cards = page.locator("[data-tm-card]");
  assert.equal(await cards.count(), 1000, "the workload mounts 1,000 production cards");

  const samples = [];
  for (let index = 0; index < 3; index++) {
    await page.evaluate(() => {
      const measurement = {
        previousBoard: document.querySelector("[data-tm-board]"),
        previousCards: [...document.querySelectorAll("[data-tm-card]")],
        started: performance.now(),
        observed: [],
      };
      measurement.observer = new PerformanceObserver((list) => {
        measurement.observed.push(...list.getEntries().map((entry) => ({
          startTime: entry.startTime,
          duration: entry.duration,
        })));
      });
      // Listening only for longtask misses Playwright evaluation stalls on
      // this Chromium; they surface as long-animation-frame instead.
      measurement.observer.observe({ entryTypes: ["longtask", "long-animation-frame"] });
      window.__taskRefreshMeasurement = measurement;
    });
    await page.evaluate(async () => {
      const { panel } = window.__taskRefreshProbe;
      const measurement = window.__taskRefreshMeasurement;
      const stall = Number(window.__taskRefreshStallMS ?? 0);
      if (stall > 0) {
        const until = performance.now() + stall;
        while (performance.now() < until) {}
        // The unchanged board paints nothing, so the negative control needs
        // a frame for long-animation-frame to report its stall.
        const marker = document.createElement("div");
        marker.style.cssText = "position:fixed;width:1px;height:1px";
        document.body.append(marker);
      }
      await panel.refresh();
      measurement.duration = performance.now() - measurement.started;
    });
    // The refresh evaluation's entries arrive only after that evaluation
    // returns, so settle frames and a task before collecting them.
    await page.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
    samples.push(await page.evaluate(() => {
      const measurement = window.__taskRefreshMeasurement;
      const ended = performance.now();
      const entries = [...measurement.observed, ...measurement.observer.takeRecords().map((entry) => ({
        startTime: entry.startTime,
        duration: entry.duration,
      }))];
      const longTasks = entries.filter((entry) =>
        entry.startTime < ended && entry.startTime + entry.duration > measurement.started,
      ).map((entry) => entry.duration);
      measurement.observer.disconnect();
      const currentCards = [...document.querySelectorAll("[data-tm-card]")];
      return {
        duration: measurement.duration,
        settled: ended - measurement.started,
        longTasks,
        sameBoard: document.querySelector("[data-tm-board]") === measurement.previousBoard,
        sameCards: currentCards.length === measurement.previousCards.length
          && currentCards.every((card, cardIndex) => card === measurement.previousCards[cardIndex]),
      };
    }));
  }
  const durations = samples.map((sample) => sample.duration);
  const median = [...durations].sort((a, b) => a - b)[1];
  const longTasks = samples.flatMap((sample) => sample.longTasks);
  const elements = await board.evaluate((element) => element.querySelectorAll("*").length);
  const htmlBytes = await board.evaluate((element) => new TextEncoder().encode(element.innerHTML).length);
  console.log(`task refresh performance: cards=1000 warm_ms=${durations.map((value) => value.toFixed(1)).join(",")} median_ms=${median.toFixed(1)} settled_ms=${samples.map((sample) => sample.settled.toFixed(1)).join(",")} long_tasks_ms=${longTasks.length === 0 ? "none" : longTasks.map((value) => value.toFixed(1)).join(",")} elements=${elements} html_bytes=${htmlBytes}`);
  assert.ok(samples.every((sample) => sample.sameBoard && sample.sameCards),
    "an unchanged warm refresh keeps the board and every card node");
  assert.ok(median <= 150, `warm refresh median ${median.toFixed(1)}ms exceeds 150ms: ${durations.join(", ")}`);
  assert.ok(longTasks.every((duration) => duration <= 100),
    `a warm refresh produced a long task over 100ms: ${longTasks.join(", ")}`);

  const workload = await page.evaluate(() => window.__taskRefreshProbe.workload);
  const expectedCounts = {
    "To do": workload.filter((task) => task.status === "pending").length,
    "In progress": workload.filter((task) => task.status === "in-progress").length,
    Done: workload.filter((task) => task.status === "done").length,
  };
  for (const [lane, count] of Object.entries(expectedCounts)) {
    assert.equal(await page.locator(`[data-tm-column-count="${lane}"]`).textContent(), String(count),
      `${lane} keeps its full column count`);
  }

  const search = page.getByRole("textbox", { name: "Search tasks" });
  const lastTitle = workload.at(-1).title;
  await search.fill(lastTitle);
  await page.waitForFunction(() => document.querySelectorAll("[data-tm-card]").length === 1);
  await page.locator("[data-tm-task='1000']").click();
  const detail = page.getByRole("dialog", { name: `Task ${workload.length}` });
  await detail.locator("[data-tm-detail-desktop]").getByText(lastTitle, { exact: true }).waitFor();
  await detail.locator("[data-tm-detail-desktop]").getByRole("button", { name: "Close task" }).click();
  await detail.waitFor({ state: "detached" });
  await search.fill("");
  await page.waitForFunction(() => document.querySelectorAll("[data-tm-card]").length === 1000);

  const todoIDs = async () => page.locator("[data-tm-column-scroll='To do'] [data-tm-task]")
    .evaluateAll((rows) => rows.map((row) => Number(row.dataset.tmTask)));
  const expectedTodo = workload.filter((task) => task.status === "pending").map((task) => task.id);
  assert.deepEqual(await todoIDs(), expectedTodo, "the full To do column retains ID order");
  await page.getByRole("button", { name: "Priority" }).click();
  const rank = { high: 0, medium: 1, low: 2 };
  const expectedPriority = workload.filter((task) => task.status === "pending").toSorted((a, b) =>
    (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3) || a.id - b.id).map((task) => task.id);
  assert.deepEqual(await todoIDs(), expectedPriority, "the full To do column retains priority order");
  await page.getByRole("button", { name: "ID", exact: true }).click();
  assert.deepEqual(await todoIDs(), expectedTodo, "the full To do column restores ID order");

  assert.deepEqual(pageErrors, [], "no uncaught page errors");
  await context.close();
  await browser.close();
  browser = undefined;

  if (stallMS === 0) {
    const negative = spawnSync(process.execPath, [import.meta.filename], {
      env: { ...process.env, NOISEDECK_REFRESH_STALL_MS: "120" },
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 90_000,
    });
    const output = `${negative.stdout ?? ""}${negative.stderr ?? ""}`;
    assert.notEqual(negative.status, 0, `the deliberate 120ms stall must fail the probe:\n${output}`);
    assert.match(output, /long task over 100ms/, "the negative probe fails through the long-task assertion");
    console.log("task refresh negative probe: deliberate 120ms stall rejected");
  }
  console.log("task refresh browser probe: all assertions passed");
} finally {
  await browser?.close();
  await vite.close();
}
