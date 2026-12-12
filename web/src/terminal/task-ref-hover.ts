// This link provider is presentational only: matches never feed identity,
// status, input, recovery, or any other authoritative state.
import type { IBufferLine, ILink, ILinkProvider, Terminal } from "@xterm/xterm";
import type { TmTask } from "../api/tasks.ts";
import {
  collectTaskIDs,
  findTaskRefs,
  resolveTask,
  type TaskRefMatch,
} from "../ui/task-ref.ts";
import { taskRefHint } from "../ui/task-card.ts";

const MAX_LOGICAL_LINE_CHARS = 4096;
const MAX_LOGICAL_LINE_ROWS = 128;

interface LogicalLineSegment {
  line: IBufferLine;
  lineIndex: number;
  start: number;
  end: number;
}

interface LogicalLine {
  text: string;
  segments: LogicalLineSegment[];
}

export interface TaskRefHoverOptions {
  // This reads the selected project's existing cache; link callbacks never fetch.
  getTags: () => [string, TmTask[]][];
  onHint: (hint: string | null) => void;
}

export class TaskRefHover {
  private disposed = false;
  private linkRegistration: { dispose(): void };
  private onScrollSub: { dispose(): void };
  private onResizeSub: { dispose(): void };
  private knownSet: Set<string> = new Set();
  private knownTags: [string, TmTask[]][] | null = null;
  private terminal: Terminal;
  private getTags: () => [string, TmTask[]][];
  private onHint: (hint: string | null) => void;

  constructor(terminal: Terminal, opts: TaskRefHoverOptions) {
    this.terminal = terminal;
    this.getTags = opts.getTags;
    this.onHint = opts.onHint;
    const provider: ILinkProvider = { provideLinks: (line, cb) => this.provideLinks(line, cb) };
    this.linkRegistration = terminal.registerLinkProvider(provider);
    this.onScrollSub = terminal.onScroll(() => this.dismiss());
    this.onResizeSub = terminal.onResize(() => this.dismiss());
  }

  dismiss(): void {
    if (this.disposed) return;
    this.onHint(null);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onHint(null);
    this.linkRegistration.dispose();
    this.onScrollSub.dispose();
    this.onResizeSub.dispose();
  }

  private tags(): [string, TmTask[]][] {
    const current = this.getTags();
    if (current !== this.knownTags) {
      this.knownTags = current;
      this.knownSet = collectTaskIDs(current);
    }
    return current;
  }

  private provideLinks(
    bufferLineNumber: number,
    callback: (links: ILink[] | undefined) => void,
  ): void {
    if (this.disposed) {
      callback(undefined);
      return;
    }
    const logical = this.logicalLine(bufferLineNumber);
    if (logical === null) {
      callback(undefined);
      return;
    }
    const refs = findTaskRefs(logical.text);
    if (refs.length === 0) {
      callback(undefined);
      return;
    }
    this.tags();
    const links: ILink[] = [];
    for (const ref of refs) {
      if (!this.knownSet.has(ref.id)) continue;
      const link = this.makeLink(logical, ref);
      if (link !== null) links.push(link);
    }
    callback(links.length > 0 ? links : undefined);
  }

  private logicalLine(bufferLineNumber: number): LogicalLine | null {
    const buffer = this.terminal.buffer.active;
    let firstIndex = bufferLineNumber - 1;
    let first = buffer.getLine(firstIndex);
    if (first === undefined) return null;
    let rows = 1;
    while (first.isWrapped) {
      if (firstIndex === 0 || rows >= MAX_LOGICAL_LINE_ROWS) return null;
      firstIndex -= 1;
      first = buffer.getLine(firstIndex);
      if (first === undefined) return null;
      rows += 1;
    }

    const segments: LogicalLineSegment[] = [];
    let text = "";
    for (let lineIndex = firstIndex; segments.length < MAX_LOGICAL_LINE_ROWS; lineIndex += 1) {
      const line = buffer.getLine(lineIndex);
      if (line === undefined) break;
      const row = line.translateToString(false);
      if (text.length + row.length > MAX_LOGICAL_LINE_CHARS) return null;
      const start = text.length;
      text += row;
      segments.push({ line, lineIndex, start, end: text.length });
      const next = buffer.getLine(lineIndex + 1);
      if (next === undefined || !next.isWrapped) break;
    }
    if (segments.length === MAX_LOGICAL_LINE_ROWS) {
      const next = buffer.getLine(segments[segments.length - 1]!.lineIndex + 1);
      if (next?.isWrapped) return null;
    }
    return { text, segments };
  }

  private makeLink(logical: LogicalLine, ref: TaskRefMatch): ILink | null {
    const id = ref.id;
    const start = stringIndexToPosition(logical.segments, ref.start, "start");
    const end = stringIndexToPosition(logical.segments, ref.end, "end");
    if (start === null || end === null) return null;
    return {
      range: { start, end },
      text: `task-${id}`,
      decorations: { pointerCursor: false, underline: true },
      hover: () => this.showHint(id),
      leave: () => this.onHint(null),
      activate: () => this.showHint(id),
      dispose: () => {},
    };
  }

  private showHint(id: string): void {
    if (this.disposed) return;
    const task = resolveTask(id, this.tags());
    this.onHint(task === null ? null : taskRefHint(task));
  }
}

function stringIndexToPosition(
  segments: LogicalLineSegment[],
  stringIndex: number,
  edge: "start" | "end",
): { x: number; y: number } | null {
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (stringIndex < segment.start || stringIndex > segment.end) continue;
    if (edge === "start" && stringIndex === segment.end && i + 1 < segments.length) continue;
    const column = stringIndexToCell(segment.line, stringIndex - segment.start);
    if (column === null) return null;
    return {
      x: edge === "start" ? column + 1 : column,
      y: segment.lineIndex + 1,
    };
  }
  return null;
}

function stringIndexToCell(line: IBufferLine, stringIndex: number): number | null {
  if (stringIndex === 0) return 0;
  let remaining = stringIndex;
  for (let column = 0; column < line.length; column += 1) {
    const cell = line.getCell(column);
    if (cell === undefined || cell.getWidth() === 0) continue;
    remaining -= cell.getChars().length || 1;
    if (remaining === 0) return column + cell.getWidth();
    if (remaining < 0) return null;
  }
  return null;
}
