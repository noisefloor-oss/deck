import test from "node:test";
import assert from "node:assert/strict";
import { AssetsPanel } from "./assets-panel-dom.ts";
import { AssetsPanelModel } from "./assets-panel.ts";
import { fixtureAssetListing } from "../../app/fixture-assets.ts";
import { ApiError } from "../../api/http.ts";

const NOW = Date.parse("2026-10-18T12:00:00Z");

const setActiveElement = (element: HTMLElement | null) => {
  Object.defineProperty(globalThis.document, "activeElement", {
    configurable: true,
    get: () => element,
  });
};

function panel(conflict?: AssetsPanelModel["conflict"]) {
  const model = new AssetsPanelModel({
    listProjectAssets: async () => fixtureAssetListing(NOW),
    deleteProjectAssets: async (_project, files) => files.map((file) => ({ path: file.path, outcome: "deleted" })),
    subscribeProjectAssetEvents: () => () => {},
    uploadProjectFile: async (_project, dest, _body, _consent) => ({ path: dest, size: 1 }),
  }, "p1");
  model.conflictQueue = conflict ? [conflict] : [];
  const panel = Object.create(AssetsPanel.prototype);
  panel.model = model;
  panel.cb = { modals: () => null };
  return panel;
}

test("a failed upload with an empty listing still shows the error region", () => {
  const model = new AssetsPanelModel({
    listProjectAssets: async () => ({ locations: [], scanned: "", preview_max_bytes: 0 }),
    deleteProjectAssets: async (_project, files) => files.map((file) => ({ path: file.path, outcome: "deleted" })),
    subscribeProjectAssetEvents: () => () => {},
    uploadProjectFile: async (_project, dest, _body, _consent) => ({ path: dest, size: 1 }),
  }, "p1");
  model.state = "ready";
  model.uploadErrors = ["shot.png: network down"];
  const panel = Object.create(AssetsPanel.prototype);
  panel.model = model;
  panel.cb = { modals: () => null };
  const html = panel.bodyHtml();
  assert.ok(html.includes("data-assets-upload-errors"));
  assert.ok(html.includes("shot.png: network down"));
});

test("the assets header carries an upload button with a hidden file input", () => {
  const html = panel().headerHtml();
  assert.ok(html.includes('data-assets-upload aria-label="Upload files into the assets folder"'));
  assert.ok(html.includes('<input data-assets-input type="file" multiple class="hidden">'));
  assert.ok(html.includes('data-hint="Upload files into this folder"'));
});

test("the conflict dialog names the existing file and offers Replace and Cancel", () => {
  const html = panel({ name: "shot.png", file: new File(["x"], "shot.png"), existing: { name: "shot.png", dir: false, size: 3, mtime: "2026-01-01T00:00:00Z", version: "v-old" } }).conflictHtml();
  assert.ok(html.includes("Replace file?"));
  assert.ok(html.includes("shot.png"));
  assert.ok(html.includes("2026-01-01T00:00:00Z"));
  assert.ok(html.includes("data-assets-replace class="));
  assert.ok(html.includes("data-assets-cancel-conflict class="));
});

interface FlowPanel {
  model: AssetsPanelModel;
  cb: { modals: () => HTMLElement | null };
  container: HTMLElement;
  dialog: "outcome" | "conflict" | null;
  dialogScreen: { element: HTMLElement; close: () => void } | null;
  lastConflictKey: string | null;
  calls: Array<["show" | "close", string | boolean]>;
  presented: string[];
  render: () => void;
  conflictHtml: () => string;
  showDialog: (kind: string) => void;
  closeDialog: (restore: boolean) => void;
}

function flowPanel(client: ConstructorParameters<typeof AssetsPanelModel>[0] = {
  listProjectAssets: async () => fixtureAssetListing(NOW),
  deleteProjectAssets: async (_project, files) => files.map((file) => ({ path: file.path, outcome: "deleted" })),
  subscribeProjectAssetEvents: () => () => {},
  uploadProjectFile: async (_project, dest, _body, _consent) => ({ path: dest, size: 1 }),
}): FlowPanel {
  let panel!: FlowPanel;
  const model = new AssetsPanelModel(client, "p1", { onChange: () => panel.render() });
  panel = Object.create(AssetsPanel.prototype) as FlowPanel;
  Object.assign(panel, {
    model,
    cb: { modals: () => null },
    container: { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] } as unknown as HTMLElement,
    dialog: null,
    dialogScreen: null,
    lastConflictKey: null,
    calls: [],
    presented: [],
    showDialog: (kind: string): void => {
      panel.calls.push(["show", kind]);
      panel.dialog = kind as FlowPanel["dialog"];
      if (kind === "conflict") panel.presented.push(panel.conflictHtml());
    },
    closeDialog: (restore: boolean): void => { panel.calls.push(["close", restore]); panel.dialog = null; },
  });
  return panel;
}

globalThis.document = { activeElement: null } as unknown as Document;
globalThis.HTMLElement = class {} as unknown as { new (): HTMLElement };

test("a fresh conflict reopens the dialog with the newly observed version", async () => {
  const panel = flowPanel();
  await panel.model.open();
  panel.model.conflictQueue = [{ name: "a.png", file: new File(["a"], "a.png"), existing: { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-old" } }];
  panel.render();
  assert.deepEqual(panel.calls, [["show", "conflict"]]);
  assert.equal(panel.lastConflictKey, "a.png@v-old");
  // A fresh 409 changes the held version: the dialog is re-presented, not left stale.
  panel.model.conflictQueue[0] = { name: "a.png", file: new File(["a"], "a.png"), existing: { name: "a.png", dir: false, size: 2, mtime: "2026-01-02T00:00:00Z", version: "v-new" } };
  panel.render();
  assert.deepEqual(panel.calls, [["show", "conflict"], ["show", "conflict"]]);
  assert.equal(panel.lastConflictKey, "a.png@v-new");
});

test("dismissing one conflict presents the next queued conflict instead of closing", async () => {
  const panel = flowPanel();
  await panel.model.open();
  panel.model.conflictQueue = [
    { name: "a.png", file: new File(["a"], "a.png"), existing: { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-a" } },
    { name: "b.png", file: new File(["b"], "b.png"), existing: { name: "b.png", dir: false, size: 2, mtime: "2026-01-02T00:00:00Z", version: "v-b" } },
  ];
  panel.render();
  assert.deepEqual(panel.calls, [["show", "conflict"]]);
  panel.model.dismissConflict();
  assert.deepEqual(panel.model.conflictQueue.map((c) => c.name), ["b.png"]);
  panel.render();
  assert.deepEqual(panel.calls, [["show", "conflict"], ["show", "conflict"]]);
  assert.equal(panel.lastConflictKey, "b.png@v-b");
});

test("dismissing the last conflict closes the dialog", async () => {
  const panel = flowPanel();
  await panel.model.open();
  panel.model.conflictQueue = [{ name: "a.png", file: new File(["a"], "a.png"), existing: { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-a" } }];
  panel.render();
  panel.model.dismissConflict();
  assert.deepEqual(panel.model.conflictQueue, []);
  panel.render();
  assert.deepEqual(panel.calls, [["show", "conflict"], ["close", true]]);
});


test("settled replacements present enabled controls for fresh and queued conflicts", async () => {
  const a = { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-a" };
  const b = { name: "b.png", dir: false, size: 2, mtime: "2026-01-02T00:00:00Z", version: "v-b" };
  const fresh = { ...a, size: 3, mtime: "2026-01-03T00:00:00Z", version: "v-fresh" };
  const uploads: Array<{ dest: string; consent: unknown }> = [];
  let outcomeFor = (dest: string): Error | Promise<{ path: string; size: number }> | null =>
    dest === ".deck/assets/a.png"
      ? new ApiError(409, "conflict", "exists", { reason: "exists", message: "a.png exists", existing: a })
      : dest === ".deck/assets/b.png"
        ? new ApiError(409, "conflict", "exists", { reason: "exists", message: "b.png exists", existing: b })
        : null;
  const panel = flowPanel({
    listProjectAssets: async () => fixtureAssetListing(NOW),
    deleteProjectAssets: async (_project, files) => files.map((file) => ({ path: file.path, outcome: "deleted" })),
    subscribeProjectAssetEvents: () => () => {},
    uploadProjectFile: async (_project, dest, _body, consent) => {
      uploads.push({ dest, consent });
      const outcome = outcomeFor(dest);
      if (outcome instanceof Error) throw outcome;
      if (outcome !== null) return outcome;
      return { path: dest, size: 1 };
    },
  });
  await panel.model.open();
  await panel.model.upload([new File(["a"], "a.png"), new File(["b"], "b.png")]);
  assert.equal(panel.model.conflict?.name, "a.png");

  let rejectFresh!: (cause: unknown) => void;
  const pending = new Promise<{ path: string; size: number }>((_resolve, reject) => { rejectFresh = reject; });
  outcomeFor = () => pending;
  const replacing = panel.model.replaceConflict();
  rejectFresh(new ApiError(409, "conflict", "changed", { reason: "changed", message: "a.png changed", existing: fresh }));
  await replacing;
  const freshDialog = panel.presented.at(-1)!;
  assert.match(freshDialog, /2026-01-03T00:00:00Z/);
  assert.doesNotMatch(freshDialog, /data-assets-replace[^>]*\sdisabled[\s>]/);
  assert.doesNotMatch(freshDialog, /data-assets-cancel-conflict[^>]*\sdisabled[\s>]/);

  outcomeFor = () => null;
  await panel.model.replaceConflict();
  assert.equal(panel.model.conflict?.name, "b.png");
  const queuedDialog = panel.presented.at(-1)!;
  assert.match(queuedDialog, /<strong>b.png<\/strong>/);
  assert.doesNotMatch(queuedDialog, /data-assets-replace[^>]*\sdisabled[\s>]/);
  assert.doesNotMatch(queuedDialog, /data-assets-cancel-conflict[^>]*\sdisabled[\s>]/);
  assert.deepEqual(uploads.at(-1)!.consent, { version: "v-fresh" });

  await panel.model.replaceConflict();
  assert.equal(panel.model.conflict, null);
  assert.deepEqual(uploads.at(-1)!.consent, { version: "v-b" });
});

test("an in-flight delete moves focus from disabled Delete to an enabled footer control", async () => {
  const panel = flowPanel({
    listProjectAssets: async () => fixtureAssetListing(NOW),
    deleteProjectAssets: async (_project, files) => files.map((file) => ({ path: file.path, outcome: "deleted" })),
    subscribeProjectAssetEvents: () => () => {},
    uploadProjectFile: async (_project, dest, _body, _consent) => ({ path: dest, size: 1 }),
  });
  await panel.model.open();
  panel.model.selectAll();

  const deleteButton = new globalThis.HTMLElement();
  Object.assign(deleteButton, {
    disabled: true,
    dataset: {},
    addEventListener: () => {},
    hasAttribute: (name: string) => name === "data-assets-delete",
    focus: () => {},
  });
  const clearButton = new globalThis.HTMLElement();
  Object.assign(clearButton, {
    disabled: false,
    dataset: {},
    addEventListener: () => {},
    focus: () => { setActiveElement(clearButton); },
  });
  const rescanButton = new globalThis.HTMLElement();
  Object.assign(rescanButton, {
    disabled: false,
    dataset: {},
    addEventListener: () => {},
    hasAttribute: (name: string) => name === "data-assets-rescan",
    focus: () => { setActiveElement(rescanButton); },
  });
  panel.container = {
    innerHTML: "",
    contains: () => true,
    querySelectorAll: () => [],
    querySelector: (selector: string) => {
      if (selector === "[data-assets-delete]") return deleteButton;
      if (selector === "[data-assets-rescan]") return rescanButton;
      if (selector.includes("[data-assets-clear]:enabled") || selector.includes("[data-assets-delete]:not([disabled])")) return clearButton;
      return null;
    },
  } as unknown as HTMLElement;
  Object.defineProperty(panel.container, "innerHTML", {
    set(_value: string) { setActiveElement(null); },
  });

  setActiveElement(deleteButton);
  panel.model.deleting = true;
  panel.render();
  assert.equal(globalThis.document.activeElement, clearButton);
  assert.equal(panel.model.deleting, true);
});

test("Rescan is the focus fallback only when no footer control is enabled", async () => {
  const panel = flowPanel();
  const deleteButton = new globalThis.HTMLElement();
  Object.assign(deleteButton, {
    disabled: true,
    dataset: {},
    addEventListener: () => {},
    hasAttribute: (name: string) => name === "data-assets-delete",
    focus: () => {},
  });
  const rescanButton = new globalThis.HTMLElement();
  Object.assign(rescanButton, {
    disabled: false,
    dataset: {},
    addEventListener: () => {},
    hasAttribute: (name: string) => name === "data-assets-rescan",
    focus: () => { setActiveElement(rescanButton); },
  });
  panel.container = {
    innerHTML: "",
    contains: () => true,
    querySelectorAll: () => [],
    querySelector: (selector: string) => {
      if (selector === "[data-assets-delete]") return deleteButton;
      if (selector === "[data-assets-rescan]") return rescanButton;
      return null;
    },
  } as unknown as HTMLElement;
  Object.defineProperty(panel.container, "innerHTML", {
    set(_value: string) { setActiveElement(null); },
  });

  setActiveElement(null);
  await panel.model.open();
  setActiveElement(deleteButton);
  panel.model.deleting = true;
  panel.render();
  assert.equal(globalThis.document.activeElement, rescanButton);
});
