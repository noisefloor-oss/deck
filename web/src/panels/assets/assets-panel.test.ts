import test, { mock } from "node:test";
import { WATCH_INTERVAL_MS } from "./assets-news.ts";
import assert from "node:assert/strict";
import { formatFileSize } from "../../lib/format.ts";
import { ApiError } from "../../api/http.ts";
import type { AssetDeleteFile, AssetDeleteResult, AssetListing } from "../../api/assets.ts";
import { fixtureAssetListing } from "../../app/fixture-assets.ts";
import {
  AssetsPanelModel,
  DELETE_BATCH,
  UNCONFIRMED_REASON,
  countWord,
  isDeletable,
  isImageAsset,
  outcomeDescription,
  outcomeFact,
  outcomeTitle,
  totalSize,
  truncatedNote,
  type AssetOutcome,
} from "./assets-panel.ts";

const NOW = Date.parse("2026-10-18T12:00:00Z");

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (cause: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

class FakeClient {
  listing: AssetListing = fixtureAssetListing(NOW);
  lists = 0;
  sent: AssetDeleteFile[][] = [];
  subscribed = 0;
  unsubscribed = 0;
  onChange: (() => void) | null = null;
  onClosed: (() => void) | null = null;
  answer: (files: AssetDeleteFile[]) => Promise<AssetDeleteResult[]> = async (files) =>
    files.map((file) => ({ path: file.path, outcome: "deleted" }));
  async listProjectAssets(): Promise<AssetListing> {
    this.lists++;
    return structuredClone(this.listing);
  }
  async deleteProjectAssets(_project: string, files: AssetDeleteFile[]): Promise<AssetDeleteResult[]> {
    this.sent.push(files);
    return this.answer(files);
  }
  async uploadProjectFile(_project: string, dest: string, body: Blob): Promise<{ path: string; size: number }> {
    return { path: dest, size: body.size };
  }
  subscribeProjectAssetEvents(_project: string, onChange: () => void, onClosed?: () => void): () => void {
    this.subscribed++;
    this.onChange = onChange;
    this.onClosed = onClosed ?? null;
    return () => {
      this.unsubscribed++;
      this.onChange = null;
      this.onClosed = null;
    };
  }
}

async function opened(client = new FakeClient()): Promise<{ client: FakeClient; model: AssetsPanelModel }> {
  const model = new AssetsPanelModel(client, "proj-1");
  await model.open();
  return { client, model };
}

test("open scans and follows the change feed; close stops following it", async () => {
  const { client, model } = await opened();
  assert.equal(model.state, "ready");
  assert.equal(client.lists, 1);
  assert.equal(client.subscribed, 1);
  client.onChange?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.lists, 2, "an assets-changed event rescans");
  model.close();
  assert.equal(client.unsubscribed, 1);
  assert.equal(client.onChange, null);
});

test("a closed feed rescans immediately and polls until the panel closes", async () => {
  const client = new FakeClient();
  const { model } = await opened(client);
  mock.timers.enable({ apis: ["setInterval"] });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    client.onClosed?.();
    await settle();
    assert.equal(client.lists, 2, "the disconnect itself triggers a rescan");

    client.listing.locations[0]!.entries = client.listing.locations[0]!.entries.filter((entry) => entry.path !== ".deck/assets/home.png");
    mock.timers.tick(WATCH_INTERVAL_MS);
    await settle();
    assert.equal(client.lists, 3);
    assert.ok(!model.entries().some((entry) => entry.path === ".deck/assets/home.png"), "a delete observed only by polling leaves the listing");

    model.close();
    mock.timers.tick(WATCH_INTERVAL_MS);
    await settle();
    assert.equal(client.lists, 3, "closing stops the fallback timer");
  } finally {
    model.close();
    mock.timers.reset();
  }
});

test("slow scans coalesce poll ticks instead of superseding every answer", async () => {
  const client = new FakeClient();
  const pending: ReturnType<typeof deferred<AssetListing>>[] = [];
  client.listProjectAssets = () => {
    const next = deferred<AssetListing>();
    pending.push(next);
    return next.promise;
  };
  const model = new AssetsPanelModel(client, "proj-1");
  const opening = model.open();
  mock.timers.enable({ apis: ["setInterval"] });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    client.onClosed?.();
    mock.timers.tick(WATCH_INTERVAL_MS);
    mock.timers.tick(WATCH_INTERVAL_MS);
    assert.equal(pending.length, 1, "a pending scan allows no unbounded requests");

    pending[0]!.resolve(client.listing);
    await settle();
    assert.equal(pending.length, 2, "ticks during the scan fold into one follow-up");
    pending[1]!.resolve(client.listing);
    await settle();
    assert.equal(model.listing, client.listing, "the completed answer is allowed to land");

    mock.timers.tick(WATCH_INTERVAL_MS);
    assert.equal(pending.length, 3, "the next interval starts one fresh scan");
    model.close();
    pending[2]!.resolve(client.listing);
    await opening;
  } finally {
    model.close();
    for (const next of pending.slice(3)) next.resolve(client.listing);
    mock.timers.reset();
  }
});

test("close fences delayed poll answers and errors, including across reopen", async () => {
  const client = new FakeClient();
  let changes = 0;
  let errors = 0;
  const model = new AssetsPanelModel(client, "proj-1", {
    onChange: () => changes++,
    onError: () => errors++,
  });
  await model.open();
  changes = 0;
  const original = model.listing;
  const first = deferred<AssetListing>();
  client.listProjectAssets = () => first.promise;
  client.onClosed?.();
  model.close();
  first.resolve(client.listing);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.listing, original, "a late answer cannot repaint a closed panel");
  assert.equal(changes, 0);
  assert.equal(errors, 0);

  const second = deferred<AssetListing>();
  client.listProjectAssets = () => second.promise;
  const reopening = model.open();
  client.onClosed?.();
  model.close();
  second.reject(new Error("late failure"));
  await reopening;
  assert.equal(errors, 0, "a late failure cannot report against a closed or newer panel");
  assert.equal(changes, 0);
});

test("the resting summary counts listed files and their bytes", async () => {
  const { model } = await opened();
  assert.equal(model.summary, "6 files · 1.1 MB");
});

test("a truncated scan says its totals are a listing and names the location", async () => {
  const client = new FakeClient();
  client.listing = fixtureAssetListing(NOW, "truncated");
  const { model } = await opened(client);
  assert.equal(model.summary, "6 files listed · 1.1 MB");
  assert.equal(truncatedNote(model.truncated), "The scan stopped at 500 entries in Build scratch, so some files there aren't listed. Totals count listed files only.");
  assert.equal(truncatedNote([...model.truncated, model.locations[0]!, model.locations[3]!]),
    "The scan stopped at 500 entries in Build scratch, Assets folder and Run receipts, so some files there aren't listed. Totals count listed files only.");
});

test("only regular unlocked files join the selection", async () => {
  const { model } = await opened();
  model.toggle(".deck/assets/home.png");
  model.toggle(".deck/assets/home-mobile.png");
  model.toggle(".deck/build/worktrees/task-7");
  model.toggle(".deck/sessions/claude-7c1e");
  assert.equal(model.selectedCount, 2);
  assert.equal(model.summary, "2 selected · 600.0 KB");
  model.toggle(".deck/assets/home.png");
  assert.equal(model.selectedCount, 1);
  model.clearSelection();
  assert.equal(model.selectedCount, 0);
});

test("select all picks every deletable file once and deselect all clears it", async () => {
  const { model } = await opened();
  const deletable = model.entries().filter(isDeletable);
  model.selectAll();
  assert.equal(model.deletableCount, 6);
  assert.equal(model.selectedCount, 6);
  assert.equal(model.summary, `6 selected · ${formatFileSize(totalSize(deletable))}`);
  assert.equal(model.allSelected, true);
  assert.equal(model.isSelected(".deck/build/worktrees/task-7"), false, "a locked folder stays out");
  model.selectAll();
  assert.equal(model.selectedCount, 6, "repeating Select all never duplicates a row");
  model.clearSelection();
  assert.equal(model.selectedCount, 0);
  assert.equal(model.allSelected, false);
});

test("delete sends exactly the selected paths with the versions they were picked at", async () => {
  const { client, model } = await opened();
  const home = model.entries().find((entry) => entry.name === "home.png")!;
  const run = model.entries().find((entry) => entry.name === "run-14.json")!;
  model.toggle(home.path);
  model.toggle(".deck/runs/run-14.json");
  // A rescan that sees a rewritten file must not move the picked version.
  client.listing.locations[0]!.entries[0]!.version = "2-rewritten";
  await model.refresh();
  const outcomes = await model.delete();
  assert.deepEqual(client.sent, [[
    { path: home.path, version: home.version },
    { path: run.path, version: run.version },
  ]]);
  assert.deepEqual(outcomes.map((o) => o.outcome), ["deleted", "deleted"]);
  assert.equal(model.selectedCount, 0);
  assert.ok(!model.entries().some((entry) => entry.path === home.path), "a deleted file leaves the list");
});

test("Select all preserves the version of an already selected row after a rewrite", async () => {
  const { client, model } = await opened();
  const home = model.entries().find((entry) => entry.name === "home.png")!;
  model.toggle(home.path);
  client.listing.locations[0]!.entries[0]!.version = "2-rewritten";
  await model.refresh();
  model.selectAll();
  await model.delete();
  const sent = client.sent.flat().find((file) => file.path === home.path);
  assert.equal(sent?.version, home.version, "bulk selection never replaces an earlier version pin");
});

test("skipped and unanswered files stay with their outcome until the next scan", async () => {
  const client = new FakeClient();
  client.answer = async (files) => [
    { path: files[0]!.path, outcome: "deleted" },
    { path: files[1]!.path, outcome: "skipped", reason: "The workspace refused: permission denied" },
  ];
  const { model } = await opened(client);
  model.toggle(".deck/assets/home.png");
  model.toggle(".deck/assets/icon-512.png");
  model.toggle(".deck/visual-diff/actual/home.png");
  const outcomes = await model.delete();
  assert.deepEqual(outcomes.map((o) => [o.outcome, o.reason]), [
    ["deleted", ""],
    ["skipped", "The workspace refused: permission denied"],
    ["unconfirmed", UNCONFIRMED_REASON],
  ]);
  assert.equal(outcomeFact(model.outcomeFor(".deck/assets/icon-512.png")!), "Skipped — the workspace refused: permission denied");
  assert.equal(outcomeFact(model.outcomeFor(".deck/visual-diff/actual/home.png")!), "Unconfirmed — delete sent, no answer");
  await model.refresh();
  assert.equal(model.outcomeFor(".deck/assets/icon-512.png"), undefined, "a rescan clears the outcomes");
});

test("a request that fails after it was sent leaves every file in it unconfirmed", async () => {
  const client = new FakeClient();
  client.answer = async () => { throw new ApiError(502, "bad_gateway", "upstream closed"); };
  const { model } = await opened(client);
  model.toggle(".deck/assets/home.png");
  model.toggle(".deck/assets/icon-512.png");
  const outcomes = await model.delete();
  assert.deepEqual(outcomes.map((o) => o.outcome), ["unconfirmed", "unconfirmed"]);
  assert.equal(model.entries().filter((entry) => entry.name.endsWith(".png")).length, 5, "nothing leaves the list");

  client.answer = async () => { throw new TypeError("Failed to fetch"); };
  model.toggle(".deck/assets/home.png");
  assert.deepEqual((await model.delete()).map((o) => o.outcome), ["unconfirmed"]);
});

test("a refusal of the whole request is an answer, not an unknown", async () => {
  const client = new FakeClient();
  client.answer = async () => { throw new ApiError(400, "bad_request", "too many files"); };
  const { model } = await opened(client);
  model.toggle(".deck/assets/home.png");
  const [outcome] = await model.delete();
  assert.equal(outcome!.outcome, "skipped");
  assert.equal(outcome!.reason, "The workspace refused the request: too many files");
});

test("a selection larger than the server's bound goes out in batches", async () => {
  const client = new FakeClient();
  const location = client.listing.locations[0]!;
  const template = location.entries[0]!;
  location.entries = Array.from({ length: DELETE_BATCH + 3 }, (_, i) => ({ ...template, path: `.deck/assets/f${i}.png`, name: `f${i}.png`, version: `v${i}` }));
  const { model } = await opened(client);
  for (const entry of location.entries) model.toggle(entry.path);
  await model.delete();
  assert.deepEqual(client.sent.map((batch) => batch.length), [DELETE_BATCH, 3]);
});

test("the outcome sentences count in words up to nine", () => {
  const make = (kinds: AssetOutcome["outcome"][]): AssetOutcome[] => kinds.map((outcome, i) => ({ path: `p${i}`, size: 1, outcome, reason: "" }));
  assert.equal(outcomeTitle(make(["deleted", "deleted", "skipped", "skipped", "unconfirmed"])), "2 of 5 files deleted");
  assert.equal(outcomeTitle(make(["deleted", "deleted"])), "2 files deleted");
  assert.equal(outcomeTitle(make(["deleted"])), "1 file deleted");
  assert.equal(outcomeDescription(make(["deleted", "deleted", "skipped", "skipped", "unconfirmed"])),
    "Two were skipped and nothing was done to them. One delete is unconfirmed — rescan to see whether it's still there.");
  assert.equal(outcomeDescription(make(["deleted"])), "");
  assert.equal(outcomeDescription(make(["skipped"])), "One was skipped and nothing was done to it.");
  assert.equal(outcomeDescription(make(["unconfirmed", "unconfirmed", "unconfirmed"])),
    "Three deletes are unconfirmed — rescan to see whether they're still there.");
  assert.equal(outcomeDescription(make(Array.from({ length: 12 }, () => "skipped"))), "12 were skipped and nothing was done to them.");
  assert.equal(countWord(9, true), "Nine");
  assert.equal(countWord(10), "10");
});

test("only image files under the preview bound get a thumbnail", () => {
  const listing = fixtureAssetListing(NOW);
  const [home, , , icon] = listing.locations[0]!.entries;
  assert.ok(isImageAsset(home!, listing.preview_max_bytes));
  assert.ok(!isImageAsset({ ...icon!, size: listing.preview_max_bytes + 1 }, listing.preview_max_bytes));
  assert.ok(!isImageAsset(listing.locations[3]!.entries[0]!, listing.preview_max_bytes));
  assert.ok(!isImageAsset(listing.locations[1]!.entries[0]!, listing.preview_max_bytes));
});

class UploadClient extends FakeClient {
  uploads: { dest: string; body: Blob; consent: unknown }[] = [];
  outcome: Error | null = null;
  outcomeFor?: (dest: string) => Error | { path: string; size: number } | Promise<{ path: string; size: number }> | null;
  override async uploadProjectFile(_project: string, dest: string, body: Blob, consent?: unknown): Promise<{ path: string; size: number }> {
    this.uploads.push({ dest, body, consent });
    const answer = this.outcomeFor ? this.outcomeFor(dest) : this.outcome;
    if (answer instanceof Error) throw answer;
    if (answer instanceof Promise) {
      const settled = await answer;
      if (settled instanceof Error) throw settled;
      return settled;
    }
    if (answer !== null && answer !== undefined) return answer;
    return { path: dest, size: body.size };
  }
}

test("upload writes each picked file into .deck/assets/<name>", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const file = new File(["x"], "shot.png");
  await model.upload([file]);
  assert.deepEqual(client.uploads.map((u) => u.dest), [".deck/assets/shot.png"]);
  assert.equal(client.lists >= 2, true, "the listing is read back after the upload");
});

test("a conflict is held with the server's observed version and replace approves exactly that file", async () => {
  const client = new UploadClient();
  const existing = { name: "shot.png", dir: false, size: 3, mtime: "2026-01-01T00:00:00Z", version: "v-old" };
  client.outcome = new ApiError(409, "conflict", "shot.png already exists", { reason: "exists", message: "shot.png already exists", existing });
  const { model } = await opened(client);
  await model.upload([new File(["x"], "shot.png")]);
  assert.equal(model.conflict?.name, "shot.png");
  assert.equal(model.conflict?.existing.version, "v-old");
  client.outcome = null;
  await model.replaceConflict();
  assert.deepEqual(client.uploads.at(-1), {
    dest: ".deck/assets/shot.png", body: client.uploads.at(-1)!.body, consent: { version: "v-old" },
  });
});

test("a non-conflict failure is reported as an error and the listing refreshes", async () => {
  const client = new UploadClient();
  client.outcome = new Error("network down");
  const { model } = await opened(client);
  await model.upload([new File(["x"], "shot.png")]);
  assert.equal(model.conflict, null);
  assert.deepEqual(model.uploadErrors, ["shot.png: network down"]);
  assert.equal(client.lists >= 2, true);
});

test("a conflict in the middle of a selection does not drop the rest of the batch", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const conflict = { name: "existing.png", dir: false, size: 2, mtime: "2026-01-01T00:00:00Z", version: "v-old" };
  client.outcomeFor = (dest) => dest === ".deck/assets/existing.png"
    ? new ApiError(409, "conflict", "existing.png already exists", { reason: "exists", message: "existing.png already exists", existing: conflict })
    : null;
  const files = [new File(["a"], "first.png"), new File(["b"], "existing.png"), new File(["c"], "last.png")];
  await model.upload(files);
  assert.equal(model.conflict?.name, "existing.png");
  // The tail was not dropped: first.png and last.png were both placed.
  assert.deepEqual(client.uploads.map((u) => u.dest).filter((d) => d !== ".deck/assets/existing.png"), [".deck/assets/first.png", ".deck/assets/last.png"]);
  client.outcomeFor = () => null;
  await model.replaceConflict();
  assert.equal(model.conflict, null, "a successful replacement retires the conflict");
  assert.deepEqual(client.uploads.at(-1)!.consent, { version: "v-old" });
  assert.deepEqual(client.uploads.at(-1)!.dest, ".deck/assets/existing.png");
  assert.equal(client.lists >= 2, true, "the listing refreshes after the answer");
});

test("cancel after a conflict still settles the rest of the batch", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  client.outcomeFor = (dest) => dest === ".deck/assets/existing.png"
    ? new ApiError(409, "conflict", "existing.png already exists", { reason: "exists", message: "existing.png already exists", existing: { name: "existing.png", dir: false, size: 2, mtime: "2026-01-01T00:00:00Z", version: "v-old" } })
    : null;
  const files = [new File(["a"], "first.png"), new File(["b"], "existing.png"), new File(["c"], "last.png")];
  await model.upload(files);
  model.dismissConflict();
  assert.equal(model.conflict, null);
  assert.deepEqual(client.uploads.map((u) => u.dest).filter((d) => d !== ".deck/assets/existing.png"), [".deck/assets/first.png", ".deck/assets/last.png"]);
  assert.equal(client.lists >= 2, true, "the listing is read back after cancel");
});

test("a failed upload with an empty listing still reports the error", async () => {
  const client = new UploadClient();
  client.listing.locations = [];
  client.outcome = new Error("network down");
  const { model } = await opened(client);
  await model.upload([new File(["x"], "shot.png")]);
  assert.deepEqual(model.uploadErrors, ["shot.png: network down"]);
  assert.equal(client.lists >= 2, true);
});

test("a second Replace uses only the freshly approved version", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const older = { name: "shot.png", dir: false, size: 3, mtime: "2026-01-01T00:00:00Z", version: "v-old" };
  client.outcome = new ApiError(409, "conflict", "shot.png already exists", { reason: "exists", message: "shot.png already exists", existing: older });
  await model.upload([new File(["x"], "shot.png")]);
  assert.equal(model.conflict?.existing.version, "v-old");
  const fresher = { name: "shot.png", dir: false, size: 3, mtime: "2026-01-02T00:00:00Z", version: "v-new" };
  client.outcome = new ApiError(409, "conflict", "shot.png changed since approval", { reason: "changed", message: "shot.png changed since approval", existing: fresher });
  await model.replaceConflict();
  assert.equal(model.conflict?.existing.version, "v-new", "the fresh 409 keeps the file and its newly observed version");
  client.outcome = null;
  await model.replaceConflict();
  assert.deepEqual(client.uploads.at(-1)!.consent, { version: "v-new" });
  assert.equal(model.conflict, null);
});

test("two conflicts are queued and answered in order", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const a = { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-a" };
  const b = { name: "b.png", dir: false, size: 2, mtime: "2026-01-02T00:00:00Z", version: "v-b" };
  const seen = new Set<string>();
  client.outcomeFor = (dest) => {
    if (seen.has(dest)) return null;
    if (dest !== ".deck/assets/a.png" && dest !== ".deck/assets/b.png") return null;
    seen.add(dest);
    return new ApiError(409, "conflict", "exists", { reason: "exists", message: `${dest} already exists`, existing: dest === ".deck/assets/a.png" ? a : b });
  };
  const files = [new File(["a"], "a.png"), new File(["b"], "b.png"), new File(["c"], "c.png")];
  await model.upload(files);
  assert.deepEqual(model.conflictQueue.map((c) => c.name), ["a.png", "b.png"]);
  await model.replaceConflict();
  assert.deepEqual(model.conflictQueue.map((c) => c.name), ["b.png"]);
  assert.deepEqual(client.uploads.at(-1)!.consent, { version: "v-a" });
  await model.replaceConflict();
  assert.deepEqual(model.conflictQueue, []);
  assert.deepEqual(client.uploads.at(-1)!.consent, { version: "v-b" });
  assert.equal(client.lists >= 2, true, "the listing refreshes after the queue settles");
});

test("cancel retires a conflict and the next one is asked", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const a = { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-a" };
  const b = { name: "b.png", dir: false, size: 2, mtime: "2026-01-02T00:00:00Z", version: "v-b" };
  const seen = new Set<string>();
  client.outcomeFor = (dest) => {
    if (seen.has(dest)) return null;
    if (dest !== ".deck/assets/a.png" && dest !== ".deck/assets/b.png") return null;
    seen.add(dest);
    return new ApiError(409, "conflict", "exists", { reason: "exists", message: `${dest} already exists`, existing: dest === ".deck/assets/a.png" ? a : b });
  };
  await model.upload([new File(["a"], "a.png"), new File(["b"], "b.png")]);
  model.dismissConflict();
  assert.deepEqual(model.conflictQueue.map((c) => c.name), ["b.png"]);
  model.dismissConflict();
  assert.deepEqual(model.conflictQueue, []);
});

test("dismissal and a second Replace are blocked while a response is pending", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const a = { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-a" };
  const b = { name: "b.png", dir: false, size: 2, mtime: "2026-01-02T00:00:00Z", version: "v-b" };
  client.outcomeFor = (dest) => dest === ".deck/assets/a.png" || dest === ".deck/assets/b.png"
    ? new ApiError(409, "conflict", "exists", { reason: "exists", message: `${dest} already exists`, existing: dest === ".deck/assets/a.png" ? a : b })
    : null;
  await model.upload([new File(["a"], "a.png"), new File(["b"], "b.png")]);
  const firstResponse = deferred<{ path: string; size: number }>();
  client.outcomeFor = () => firstResponse.promise;
  const first = model.replaceConflict();
  assert.equal(client.uploads.length, 3);
  assert.equal(model.replacingBusy, true);
  model.dismissConflict();
  await model.replaceConflict();
  assert.equal(client.uploads.length, 3, "a second choice cannot send another request");
  assert.deepEqual(model.conflictQueue.map((c) => c.name), ["a.png", "b.png"]);
  firstResponse.resolve({ path: ".deck/assets/a.png", size: 1 });
  await first;
  assert.deepEqual(model.conflictQueue.map((c) => c.name), ["b.png"], "the successful response retires only the captured item");
  assert.equal(model.replacingBusy, false);

  const secondResponse = deferred<{ path: string; size: number }>();
  client.outcomeFor = () => secondResponse.promise;
  const second = model.replaceConflict();
  assert.equal(client.uploads.length, 4);
  secondResponse.resolve({ path: ".deck/assets/b.png", size: 2 });
  await second;
  assert.deepEqual(model.conflictQueue, []);
});

test("a fresh 409 during a pending response updates only the captured item", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const a = { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-a" };
  const b = { name: "b.png", dir: false, size: 2, mtime: "2026-01-02T00:00:00Z", version: "v-b" };
  client.outcomeFor = (dest) => dest === ".deck/assets/a.png" || dest === ".deck/assets/b.png"
    ? new ApiError(409, "conflict", "exists", { reason: "exists", message: `${dest} already exists`, existing: dest === ".deck/assets/a.png" ? a : b })
    : null;
  await model.upload([new File(["a"], "a.png"), new File(["b"], "b.png")]);
  const firstResponse = deferred<{ path: string; size: number }>();
  const fresh = { name: "a.png", dir: false, size: 2, mtime: "2026-01-03T00:00:00Z", version: "v-fresh" };
  client.outcomeFor = () => firstResponse.promise;
  const first = model.replaceConflict();
  assert.equal(client.uploads.length, 3);
  model.dismissConflict();
  assert.deepEqual(model.conflictQueue.map((c) => c.name), ["a.png", "b.png"]);
  firstResponse.reject(new ApiError(409, "conflict", "changed", { reason: "changed", message: "a.png changed since approval", existing: fresh }));
  await first;
  assert.deepEqual(model.conflictQueue.map((c) => c.existing.version), ["v-fresh", "v-b"]);

  const secondResponse = deferred<{ path: string; size: number }>();
  client.outcomeFor = () => secondResponse.promise;
  const second = model.replaceConflict();
  assert.equal(client.uploads.length, 4);
  secondResponse.resolve({ path: ".deck/assets/a.png", size: 2 });
  await second;
  assert.deepEqual(model.conflictQueue.map((c) => c.name), ["b.png"]);
  assert.deepEqual(client.uploads.at(-1)!.consent, { version: "v-fresh" });

  const thirdResponse = deferred<{ path: string; size: number }>();
  client.outcomeFor = () => thirdResponse.promise;
  const third = model.replaceConflict();
  assert.equal(client.uploads.length, 5);
  thirdResponse.resolve({ path: ".deck/assets/b.png", size: 2 });
  await third;
  assert.deepEqual(model.conflictQueue, []);
  assert.deepEqual(client.uploads.at(-1)!.consent, { version: "v-b" });
});

test("replacement waits for the initial batch to finish its trailing files", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const existing = { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-a" };
  const trailing = deferred<{ path: string; size: number }>();
  client.outcomeFor = (dest) => dest === ".deck/assets/a.png"
    ? new ApiError(409, "conflict", "exists", { reason: "exists", message: "a.png exists", existing })
    : trailing.promise;
  const batch = model.upload([new File(["a"], "a.png"), new File(["b"], "b.png")]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.uploads.length, 2);
  assert.equal(model.conflict?.name, "a.png");
  assert.equal(model.replacingBusy, true);
  await model.replaceConflict();
  assert.equal(client.uploads.length, 2, "Replace cannot overlap the trailing upload");
  trailing.resolve({ path: ".deck/assets/b.png", size: 1 });
  await batch;
  assert.equal(model.replacingBusy, false);
  client.outcomeFor = () => null;
  await model.replaceConflict();
  assert.equal(client.uploads.length, 3);
  assert.deepEqual(client.uploads.at(-1)!.consent, { version: "v-a" });
  assert.equal(model.conflict, null);
});

test("an upload refresh cannot join a scan runner that has already finished", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const response = deferred<{ path: string; size: number }>();
  client.outcomeFor = () => response.promise;
  const uploading = model.upload([new File(["a"], "a.png")]);
  const refreshed = model.refresh();
  await Promise.resolve();
  const updated = structuredClone(client.listing);
  updated.scanned = "2026-10-18T12:00:01Z";
  client.listing = updated;
  response.resolve({ path: ".deck/assets/a.png", size: 1 });
  await uploading;
  await refreshed;
  assert.equal(model.listing?.scanned, updated.scanned);
  assert.equal(client.lists, 3, "the post-upload request starts a fresh scan");
});

test("replacement waits for a scan that was already running and its follow-up", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const old = { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-old" };
  const fresh = { ...old, version: "v-fresh" };
  client.outcome = new ApiError(409, "conflict", "exists", { reason: "exists", message: "a.png already exists", existing: old });
  await model.upload([new File(["a"], "a.png")]);
  const scans: ReturnType<typeof deferred<AssetListing>>[] = [];
  client.listProjectAssets = () => {
    const scan = deferred<AssetListing>();
    scans.push(scan);
    return scan.promise;
  };
  const outside = model.refresh();
  client.outcome = new ApiError(409, "conflict", "changed", { reason: "changed", message: "a.png changed", existing: fresh });
  let settled = false;
  const replacement = model.replaceConflict().then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.uploads.length, 2);
  assert.equal(model.replacingBusy, true);
  await model.replaceConflict();
  assert.equal(client.uploads.length, 2);

  scans[0]!.resolve(client.listing);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scans.length, 2, "the replacement folds into one follow-up scan");
  assert.equal(settled, false, "the first scan alone does not settle replacement");
  assert.equal(model.replacingBusy, true);
  scans[1]!.resolve(client.listing);
  await outside;
  await replacement;
  assert.equal(model.replacingBusy, false);
  assert.equal(model.conflict?.existing.version, "v-fresh");

  client.listProjectAssets = async () => structuredClone(client.listing);
  client.outcome = null;
  await model.replaceConflict();
  assert.equal(client.uploads.length, 3);
  assert.equal(model.conflict, null);
});

test("a pending post-conflict refresh keeps further choices blocked", async () => {
  const client = new UploadClient();
  const { model } = await opened(client);
  const old = { name: "a.png", dir: false, size: 1, mtime: "2026-01-01T00:00:00Z", version: "v-old" };
  const fresh = { ...old, version: "v-fresh" };
  client.outcome = new ApiError(409, "conflict", "exists", { reason: "exists", message: "a.png already exists", existing: old });
  await model.upload([new File(["a"], "a.png")]);
  client.outcome = new ApiError(409, "conflict", "changed", { reason: "changed", message: "a.png changed", existing: fresh });
  const scan = deferred<AssetListing>();
  client.listProjectAssets = () => scan.promise;
  const first = model.replaceConflict();
  await Promise.resolve();
  assert.equal(model.replacingBusy, true);
  assert.equal(client.uploads.length, 2);
  await model.replaceConflict();
  model.dismissConflict();
  assert.equal(client.uploads.length, 2);
  assert.equal(model.conflict?.existing.version, "v-fresh");
  scan.resolve(client.listing);
  await first;
  assert.equal(model.replacingBusy, false);
  client.outcome = null;
  await model.replaceConflict();
  assert.equal(client.uploads.length, 3);
  assert.deepEqual(client.uploads.at(-1)!.consent, { version: "v-fresh" });
  assert.equal(model.conflict, null);
});
