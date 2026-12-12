import assert from "node:assert/strict";
import test from "node:test";
import type { ILink, ILinkProvider, Terminal } from "@xterm/xterm";

import { TaskRefHover } from "./task-ref-hover.ts";
import type { TmTask } from "../api/tasks.ts";

interface FakeCell {
  getChars(): string;
  getWidth(): number;
}

class FakeLine {
  private cells: Array<{ chars: string; width: number }> = [];
  private text: string;
  readonly isWrapped: boolean;

  constructor(text: string, isWrapped = false) {
    this.text = text;
    this.isWrapped = isWrapped;
    for (const char of text) {
      const width = char === "界" || char === "🎯" ? 2 : 1;
      this.cells.push({ chars: char, width });
      if (width === 2) this.cells.push({ chars: "", width: 0 });
    }
  }

  get length(): number { return this.cells.length; }
  getCell(x: number): FakeCell | undefined {
    const cell = this.cells[x];
    if (cell === undefined) return undefined;
    return {
      getChars: () => cell.chars,
      getWidth: () => cell.width,
    };
  }
  translateToString(): string { return this.text; }
}

class FakeTerminal {
  provider: ILinkProvider | null = null;
  scrollListeners: Array<() => void> = [];
  resizeListeners: Array<() => void> = [];
  lines = new Map<number, string>();
  wrappedLines = new Set<number>();
  lineRequests: number[] = [];
  registered = false;
  linkProviderDisposed = false;

  registerLinkProvider(provider: ILinkProvider): { dispose(): void } {
    this.provider = provider;
    this.registered = true;
    return { dispose: () => { this.linkProviderDisposed = true; } };
  }
  onScroll(fn: () => void): { dispose(): void } {
    this.scrollListeners.push(fn);
    return { dispose: () => { this.scrollListeners = this.scrollListeners.filter((l) => l !== fn); } };
  }
  onResize(fn: () => void): { dispose(): void } {
    this.resizeListeners.push(fn);
    return { dispose: () => { this.resizeListeners = this.resizeListeners.filter((l) => l !== fn); } };
  }
  emitScroll(): void { for (const l of this.scrollListeners) l(); }
  emitResize(): void { for (const l of this.resizeListeners) l(); }

  readonly buffer = {
    active: {
      getLine: (y: number): FakeLine | undefined => {
        this.lineRequests.push(y);
        const text = this.lines.get(y);
        return text === undefined ? undefined : new FakeLine(text, this.wrappedLines.has(y));
      },
    },
  };

  asTerminal(): Terminal {
    return this as unknown as Terminal;
  }
}

const sampleTags: [string, TmTask[]][] = [
  ["master", [
    { id: "126", title: "hover card task", status: "in-progress", priority: "high" },
    { id: "200", title: "another task", status: "pending" },
  ]],
];

function makeHover(opts: {
  term: FakeTerminal;
  tags?: [string, TmTask[]][];
  hints?: Array<string | null>;
}): { hover: TaskRefHover; term: FakeTerminal; hints: Array<string | null> } {
  const hints = opts.hints ?? [];
  const tags = opts.tags ?? sampleTags;
  const hover = new TaskRefHover(opts.term.asTerminal(), {
    getTags: () => tags,
    onHint: (hint) => hints.push(hint),
  });
  return { hover, term: opts.term, hints };
}

function linksFor(term: FakeTerminal, lineNumber: number): ILink[] | undefined {
  assert.ok(term.provider !== null, "link provider was not registered");
  let out: ILink[] | undefined;
  term.provider.provideLinks(lineNumber, (l) => { out = l; });
  return out;
}

test("registers exactly one link provider on the terminal", () => {
  const term = new FakeTerminal();
  const { hover } = makeHover({ term });
  assert.ok(term.registered);
  hover.dispose();
});

test("provideLinks returns a link for a resolvable reference on the line", () => {
  const term = new FakeTerminal();
  term.lines.set(2, "see Task 126 for the plan");
  const { hover } = makeHover({ term });
  const links = linksFor(term, 3);
  assert.ok(links !== undefined && links.length === 1, "exactly one link");
  const link = links![0]!;
  assert.equal(link.range.start.x, 5, "start column is 1-based ('see ' is 4 chars)");
  assert.equal(link.range.start.y, 3);
  assert.equal(link.range.end.x, 12, "end column is the inclusive final cell");
  assert.equal(link.range.end.y, 3);
  assert.equal(term.lineRequests[0], 2, "xterm's 1-based provider y maps to its 0-based buffer");
  assert.equal(link.decorations?.pointerCursor, false);
  assert.equal(link.decorations?.underline, true);
  hover.dispose();
});

test("link ranges use terminal cells when wide glyphs precede a reference", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "界 Task 126");
  const { hover } = makeHover({ term });
  const link = linksFor(term, 1)?.[0];
  assert.ok(link !== undefined);
  assert.equal(link.range.start.x, 4);
  assert.equal(link.range.end.x, 11);
  hover.dispose();
});

test("a reference split by an xterm wrap maps to a multi-row range", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "Task ");
  term.lines.set(1, "126");
  term.wrappedLines.add(1);
  const { hover } = makeHover({ term });
  for (const providerLine of [1, 2]) {
    const link = linksFor(term, providerLine)?.[0];
    assert.ok(link !== undefined);
    assert.deepEqual(link.range, {
      start: { x: 1, y: 1 },
      end: { x: 3, y: 2 },
    });
  }
  hover.dispose();
});

test("wide cells map correctly when a reference continues on a wrapped row", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "🎯Task ");
  term.lines.set(1, "126");
  term.wrappedLines.add(1);
  const { hover } = makeHover({ term });
  const link = linksFor(term, 2)?.[0];
  assert.ok(link !== undefined);
  assert.deepEqual(link.range, {
    start: { x: 3, y: 1 },
    end: { x: 3, y: 2 },
  });
  hover.dispose();
});

test("hard-newline neighbors never form a cross-line reference", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "Task ");
  term.lines.set(1, "126");
  const { hover } = makeHover({ term });
  assert.equal(linksFor(term, 1), undefined);
  assert.equal(linksFor(term, 2), undefined);
  hover.dispose();
});

test("the task-dash form linkifies too", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "blocked by task-200 yes");
  const { hover } = makeHover({ term });
  const links = linksFor(term, 1);
  assert.ok(links !== undefined && links.length === 1);
  hover.dispose();
});

test("provideLinks returns undefined when no reference is present", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "just prose, nothing here");
  const { hover } = makeHover({ term });
  assert.equal(linksFor(term, 1), undefined);
  hover.dispose();
});

test("an unknown id fails closed: no link is produced", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "see Task 9999 nowhere");
  const { hover } = makeHover({ term });
  assert.equal(linksFor(term, 1), undefined);
  hover.dispose();
});

test("multiple resolvable references on a line each become a link", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "Task 126 then task-200");
  const { hover } = makeHover({ term });
  const links = linksFor(term, 1);
  assert.equal(links?.length, 2);
  hover.dispose();
});

test("a line past the buffer end yields undefined, not a throw", () => {
  const term = new FakeTerminal();
  const { hover } = makeHover({ term });
  assert.equal(linksFor(term, 99), undefined);
  hover.dispose();
});

test("a bare '#126' is not linkified in the terminal", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "fixed in #126");
  const { hover } = makeHover({ term });
  assert.equal(linksFor(term, 1), undefined);
  hover.dispose();
});

test("hover and activation publish the task summary to the info bar", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "Task 126");
  const { hover, hints } = makeHover({ term });
  const link = linksFor(term, 1)![0]!;
  link.hover?.({} as MouseEvent, link.text);
  assert.equal(hints.at(-1), "Task 126: hover card task · In progress · high priority");
  link.leave?.({} as MouseEvent, link.text);
  assert.equal(hints.at(-1), null);
  link.activate({} as MouseEvent, link.text);
  assert.equal(hints.at(-1), "Task 126: hover card task · In progress · high priority");
  hover.dispose();
});

test("terminal scroll and resize clear the task summary", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "Task 126");
  const { hover, hints } = makeHover({ term });
  const link = linksFor(term, 1)![0]!;
  link.hover?.({} as MouseEvent, link.text);
  term.emitScroll();
  assert.equal(hints.at(-1), null);
  link.hover?.({} as MouseEvent, link.text);
  term.emitResize();
  assert.equal(hints.at(-1), null);
  hover.dispose();
});

test("dispose clears the summary and provider registration", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "Task 126");
  const { hover, hints } = makeHover({ term });
  linksFor(term, 1)![0]!.hover?.({} as MouseEvent, "task-126");
  hover.dispose();
  assert.equal(hints.at(-1), null);
  assert.equal(term.linkProviderDisposed, true);
  assert.equal(term.scrollListeners.length, 0);
  assert.equal(term.resizeListeners.length, 0);
  assert.equal(linksFor(term, 1), undefined);
});

test("hint resolution uses the current task cache", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "Task 126");
  let tags: [string, TmTask[]][] = [["master", [{ id: "126", title: "current title", status: "pending" }]]];
  const hints: Array<string | null> = [];
  const hover = new TaskRefHover(term.asTerminal(), {
    getTags: () => tags,
    onHint: (hint) => hints.push(hint),
  });
  const link = linksFor(term, 1)![0]!;
  tags = [["master", []]];
  link.hover?.({} as MouseEvent, link.text);
  assert.equal(hints.at(-1), null);
  hover.dispose();
});

test("a cache refresh that adds an id makes it resolvable on the next call", () => {
  const term = new FakeTerminal();
  term.lines.set(0, "Task 300");
  let tags: [string, TmTask[]][] = [["master", []]];
  const hover = new TaskRefHover(term.asTerminal(), {
    getTags: () => tags,
    onHint: () => {},
  });
  assert.equal(linksFor(term, 1), undefined);
  tags = [["master", [{ id: "300", title: "new task", status: "pending" }]]];
  assert.equal(linksFor(term, 1)?.length, 1);
  hover.dispose();
});
