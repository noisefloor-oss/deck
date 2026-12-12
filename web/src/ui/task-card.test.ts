import assert from "node:assert/strict";
import test from "node:test";

import {
  taskDependenciesHtml,
  taskRefHint,
} from "./task-card.ts";

test("a task reference explains itself in the info bar", () => {
  assert.equal(taskRefHint({
    id: "203",
    title: "Theme-correct preview",
    status: "in-progress",
    priority: "high",
    dependencies: ["200"],
  }), "Task 203: Theme-correct preview · In progress · high priority");
});

test("each resolvable dependency is an independent task reference", () => {
  const html = taskDependenciesHtml(["1", "2", "404"], new Set(["1", "2"]));
  assert.match(html, /data-task-ref="1"[^>]*tabindex="0"[^>]*aria-label="Task 1"/);
  assert.match(html, /data-task-ref="2"[^>]*tabindex="0"[^>]*aria-label="Task 2"/);
  assert.match(html, /data-task-dependency-inert>404<\/span>/);
  assert.equal((html.match(/data-task-ref=/g) ?? []).length, 2);
});

test("a card's resolvable dependencies are inert text, never tabbable", () => {
  const html = taskDependenciesHtml(["1", "2", "404"], new Set(["1", "2"]), false);
  assert.equal((html.match(/data-task-ref=/g) ?? []).length, 0, "no reference markup");
  assert.equal(html.includes("tabindex"), false, "nothing is focusable");
  assert.match(html, /data-task-dependency-inert>1<\/span>/);
  assert.match(html, /data-task-dependency-inert>2<\/span>/);
  assert.match(html, /data-task-dependency-inert>404<\/span>/);
});
