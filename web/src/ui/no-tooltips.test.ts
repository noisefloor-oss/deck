import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

async function productionSources(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await productionSources(path));
    else if (/\.(?:ts|tsx|js|mjs|html)$/.test(entry.name) && !/\.test\.[^.]+$/.test(entry.name)) files.push(path);
  }
  return files;
}

test("no Deck source renders a native tooltip or task-preview tooltip", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const offenders: string[] = [];
  for (const path of await productionSources(root)) {
    const source = await readFile(path, "utf8");
    const propertyTooltip = source.split("\n").some((line) =>
      /\.title\s*=(?!=)/.test(line) && !/(?:frame|document)\.title\s*=(?!=)/.test(line));
    if (/<[a-z][^>]*\btitle\s*=\s*(?:"|'|\{)/gis.test(source) ||
        /setAttribute\(\s*["']title["']/.test(source) || propertyTooltip ||
        /data-task-ref-popover|TASK_POPOVER_CLASS|taskCardPopoverHtml|data-tooltip/.test(source)) {
      offenders.push(path);
    }
  }
  assert.deepEqual(offenders, [], "explanations belong in the info bar, never native or custom hover tooltips");
});

test("every workspace resize separator explains itself through the info bar", async () => {
  const { workspaceLayout } = await import("../app/layout.ts");
  const handles = workspaceLayout().match(/<div data-(?:sidebar|panel)-resize[^>]*>/gs) ?? [];
  assert.equal(handles.length, 5);
  for (const handle of handles) {
    assert.match(handle, /data-hint="[^"]+"/);
    assert.match(handle, /aria-description="[^"]+"/);
    assert.doesNotMatch(handle, /\btitle\s*=/);
  }
});
