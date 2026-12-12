import type { TmTask } from "../api/tasks.ts";
import { escapeHtml } from "../lib/escape.ts";
import { priorityLabel, taskID, taskStatusFacts } from "../lib/task-facts.ts";

export const TASK_REF_ATTR = "data-task-ref";

// escapedText has already passed through the markdown renderer's untrusted-text boundary.
export function taskRefLinkHtml(escapedText: string, id: string): string {
  return `<span ${TASK_REF_ATTR}="${escapeHtml(id)}" tabindex="0"
    aria-label="Task ${escapeHtml(id)}" aria-description="Task ${escapeHtml(id)}" data-hint="Task ${escapeHtml(id)}"
    class="cursor-help rounded-mark bg-surface-muted px-1 font-medium text-text-primary underline decoration-dotted underline-offset-2">${escapedText}</span>`;
}

// interactive=false renders resolvable dependencies as inert text rather
// than tabbable references: the card is a <button>, so a nested focusable
// element would both be invalid markup and add a keyboard stop. The detail
// dialog keeps the interactive form.
export function taskDependenciesHtml(
  dependencies: TmTask["dependencies"],
  resolvable: ReadonlySet<string>,
  interactive = true,
): string {
  if (!dependencies || dependencies.length === 0) return "";
  return dependencies.map((raw) => {
    const id = taskID(raw);
    return interactive && resolvable.has(id)
      ? taskRefLinkHtml(escapeHtml(id), id)
      : `<span data-task-dependency-inert>${escapeHtml(id)}</span>`;
  }).join(", ");
}

export function taskRefHint(t: TmTask): string {
  const { label } = taskStatusFacts(t);
  const priority = t.priority ? ` · ${priorityLabel(t.priority)} priority` : "";
  return `Task ${taskID(t.id)}: ${t.title} · ${label}${priority}`;
}
