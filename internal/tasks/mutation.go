package tasks

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	addTaskTimeout      = 30 * time.Second
	addTaskMaxFieldSize = 64 << 10
)

var ErrInvalidTask = errors.New("taskmaster: invalid task")

type AddTaskInput struct {
	Title        string   `json:"title"`
	Description  string   `json:"description"`
	Details      string   `json:"details"`
	Priority     string   `json:"priority"`
	Status       string   `json:"status,omitempty"`
	Dependencies []string `json:"dependencies,omitempty"`
}

type AddTaskResult struct {
	ID string `json:"id"`
}

type addTaskExitError struct {
	err error
}

func (e *addTaskExitError) Error() string { return "taskmaster: noise tasks add exited unsuccessfully" }
func (e *addTaskExitError) Unwrap() error { return e.err }

type addTaskStatusError struct {
	id  string
	err error
}

func (e *addTaskStatusError) Error() string {
	return fmt.Sprintf("taskmaster: task %s was created, but its lane could not be changed", e.id)
}
func (e *addTaskStatusError) Unwrap() error { return e.err }

func validateAddTask(input AddTaskInput) (AddTaskInput, error) {
	input.Title = strings.TrimSpace(input.Title)
	input.Description = strings.TrimSpace(input.Description)
	input.Details = strings.TrimSpace(input.Details)
	input.Priority = strings.TrimSpace(input.Priority)
	input.Status = strings.TrimSpace(input.Status)
	if input.Title == "" {
		return AddTaskInput{}, fmt.Errorf("%w: title is required", ErrInvalidTask)
	}
	for name, value := range map[string]string{
		"title": input.Title, "description": input.Description, "details": input.Details,
	} {
		if len(value) > addTaskMaxFieldSize {
			return AddTaskInput{}, fmt.Errorf("%w: %s is too long", ErrInvalidTask, name)
		}
	}
	switch input.Priority {
	case "high", "medium", "low":
	default:
		return AddTaskInput{}, fmt.Errorf("%w: priority must be high, medium, or low", ErrInvalidTask)
	}
	switch input.Status {
	case "", "pending", "in-progress", "done":
	default:
		return AddTaskInput{}, fmt.Errorf("%w: status must be pending, in-progress, or done", ErrInvalidTask)
	}
	for i := range input.Dependencies {
		input.Dependencies[i] = strings.TrimSpace(input.Dependencies[i])
		if input.Dependencies[i] == "" {
			return AddTaskInput{}, fmt.Errorf("%w: dependency ids must not be empty", ErrInvalidTask)
		}
		if strings.Contains(input.Dependencies[i], ",") {
			return AddTaskInput{}, fmt.Errorf("%w: dependency ids must not contain commas", ErrInvalidTask)
		}
	}
	if len(strings.Join(input.Dependencies, ",")) > addTaskMaxFieldSize {
		return AddTaskInput{}, fmt.Errorf("%w: dependencies are too long", ErrInvalidTask)
	}
	return input, nil
}

func addTaskEngineArgv(input AddTaskInput) []string {
	argv := []string{
		"tasks", "add",
		"-title", input.Title,
		"-description", input.Description,
		"-details", input.Details,
		"-priority", input.Priority,
	}
	if len(input.Dependencies) > 0 {
		argv = append(argv, "-dependencies", strings.Join(input.Dependencies, ","))
	}
	return append(argv, "-json")
}

// AddTask invokes the pinned Tasks engine against the repository-family
// store selected by its context. Values occupy argv entries
// only; there is no shell, PATH lookup, browser-owned write, or schema
// replica. The engine's working directory is the anchored project root, so
// store discovery binds to the registered project exactly as its context did.
func (h *Handler) addTask(parent context.Context, projectID string, raw AddTaskInput) (*AddTaskResult, error) {
	input, err := validateAddTask(raw)
	if err != nil {
		return nil, err
	}
	p, err := h.projects.Get(parent, projectID)
	if err != nil {
		return nil, err
	}
	root, err := openEngineTaskRoot(parent, h.executable, p.CanonicalPath, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	if !root.initialized {
		return nil, ErrNotTaskmasterProject
	}
	if !root.writable {
		return nil, ErrTaskStateReadOnly
	}
	ctx, cancel := context.WithTimeout(parent, addTaskTimeout)
	defer cancel()
	cmd, err := newTaskCommand(ctx, h.executable, root, addTaskEngineArgv(input)...)
	if err != nil {
		return nil, err
	}
	cmd.Env = withoutEnvironment(os.Environ(), "NOISE_PROJECT_DIR")
	var stdout, stderr boundedBuffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, fmt.Errorf("taskmaster: noise tasks add canceled: %w", ctx.Err())
		}
		return nil, &addTaskExitError{err: err}
	}
	if stdout.overflow || stderr.overflow {
		return nil, errors.New("taskmaster: noise tasks add output exceeded limit")
	}
	var result AddTaskResult
	dec := json.NewDecoder(bytes.NewReader(stdout.buf.Bytes()))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&result); err != nil || result.ID == "" {
		return nil, errors.New("taskmaster: noise tasks add returned invalid JSON")
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, errors.New("taskmaster: noise tasks add returned trailing data")
	}
	if input.Status != "" && input.Status != "pending" {
		if err := h.setInitialTaskStatus(ctx, root, result.ID, input.Status); err != nil {
			return nil, &addTaskStatusError{id: result.ID, err: err}
		}
	}
	return &result, nil
}

func (h *Handler) setInitialTaskStatus(ctx context.Context, root *taskRoot, id, status string) error {
	raw, err := runTaskEngine(ctx, h.executable, root, "show", "--json", id)
	if err != nil {
		return err
	}
	var task Task
	if err := decodeOneJSON(raw, &task); err != nil || task.Revision <= 0 {
		return errors.New("taskmaster: noise tasks show returned invalid created-task JSON")
	}
	if task.Status == status {
		return nil
	}
	_, err = runTaskEngine(ctx, h.executable, root,
		"set-status", "--revision", strconv.Itoa(task.Revision), id, status)
	return err
}
