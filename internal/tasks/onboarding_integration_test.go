package tasks

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/rs/zerolog"
)

// Exercise the same engine-backed operations the first-project tutorial uses,
// including mutations through Deck rather than directly through a test CLI.
func TestTasksFirstProjectRoundTrip(t *testing.T) {
	binaries := buildTaskBinaries(t)
	projects, p := newProjectEnv(t)
	h := NewHandler(projects, binaries.noise, zerolog.Nop())
	ctx := context.Background()
	result, err := h.initialize(ctx, p.ID)
	if err != nil || result.AlreadyDone {
		t.Fatalf("initialize: %+v, %v", result, err)
	}
	if err := WritePRDFileWithEngine(ctx, binaries.noise, p.CanonicalPath, "reading-list.md", "# Reading list", false); err != nil {
		t.Fatal(err)
	}
	assertFileBody(t, filepath.Join(p.CanonicalPath, ".tasks", "docs", "reading-list.md"), "# Reading list")
	added, err := h.addTask(ctx, p.ID, AddTaskInput{Title: "Unread filter", Description: "One change", Details: "Leave tests unchanged", Priority: "medium"})
	if err != nil {
		t.Fatal(err)
	}
	read, err := ReadTasksWithEngine(ctx, binaries.noise, p.CanonicalPath)
	if err != nil || len(read["main"].Tasks) != 1 || read["main"].Tasks[0].Title != "Unread filter" {
		t.Fatalf("read: %+v, %v", read, err)
	}
	if out, stderr, exit := engineRunAt(t, p.CanonicalPath, binaries.noise, "tasks", "set-status", "--revision", strconv.Itoa(read["main"].Tasks[0].Revision), added.ID, "done"); exit != 0 {
		t.Fatalf("finish task: %d, %s, %s", exit, out, stderr)
	}
	read, err = ReadTasksWithEngine(ctx, binaries.noise, p.CanonicalPath)
	if err != nil || read["main"].Tasks[0].Status != "done" {
		t.Fatalf("refresh status: %+v, %v", read, err)
	}
	inProgress, err := h.addTask(ctx, p.ID, AddTaskInput{
		Title: "Reading view", Description: "One screen", Details: "Keep the board canonical",
		Priority: "high", Status: "in-progress", Dependencies: []string{added.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	read, err = ReadTasksWithEngine(ctx, binaries.noise, p.CanonicalPath)
	if err != nil {
		t.Fatal(err)
	}
	created := findTask(read["main"].Tasks, inProgress.ID, "")
	if created == nil || created.Status != "in-progress" || len(created.Dependencies) != 1 ||
		fmt.Sprint(created.Dependencies[0]) != added.ID {
		t.Fatalf("created task: %+v", created)
	}
	_, err = h.addTask(ctx, p.ID, AddTaskInput{
		Title: "Unknown prerequisite", Priority: "medium", Dependencies: []string{"404"},
	})
	var addErr *addTaskExitError
	if !errors.As(err, &addErr) {
		t.Fatalf("unknown dependency = %v, want engine add failure", err)
	}
	read, err = ReadTasksWithEngine(ctx, binaries.noise, p.CanonicalPath)
	if err != nil || len(read["main"].Tasks) != 2 {
		t.Fatalf("unknown dependency mutated the store: %+v, %v", read, err)
	}
	if _, err := os.Stat(filepath.Join(p.CanonicalPath, ".git", "noise-tasks", "tasks.sqlite")); err != nil {
		t.Fatal(err)
	}
	result, err = h.initialize(ctx, p.ID)
	if err != nil || !result.AlreadyDone {
		t.Fatalf("repeat initialize: %+v, %v", result, err)
	}
}
