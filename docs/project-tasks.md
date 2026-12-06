# Project tasks

Task boards are driven by the bundled Tasks engine, not by Deck itself.
The image pins Tasks v2.11.2 at commit
`3a391c3329ff108dab8d3f3e1382015f68b3c54f` and uses `noise tasks` as its
command-line interface.

Deck discovers each project's task state through the engine's versioned,
read-only `noise tasks context --json` schema 5 contract. The only
task-state authority is the repository-family SQLite store at
`<git-common-dir>/noise-tasks/tasks.sqlite`. Linked worktrees of one
repository share current revisions and claims, and no file inside a
worktree is task state. Tasks 2.11.2 uses SQLite store schema 7; the context
JSON schema remains 5. Migration or adoption recovery blocks access until
the engine completes recovery.

Before an older store's first write with Tasks 2.11.2, stop family writers,
verify a backup, and update every checkout and linked worktree to the same
release. The first write upgrades the store to schema 7. Older binaries then
refuse that store. Read-only context inspection leaves the store schema alone.

A task family whose one-way migration from the retired JSON store is
incomplete fails closed. The engine's own migration guide owns that
procedure.

## Native macOS

Native macOS supports task initialization, manual tasks, board reads and
PRD uploads through the configured Tasks CLI. Generate tasks from a PRD on
Linux or macOS through Deck's descriptor handoff. On other platforms, PRD
task generation is not supported; add tasks manually or use the Tasks CLI.
The first-project tutorial does not need PRD generation.
