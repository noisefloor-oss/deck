package deploy

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestComponentCandidateSelectsExactLocalSource(t *testing.T) {
	git := func(directory string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", directory}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=fixture", "GIT_AUTHOR_EMAIL=fixture@example.invalid",
			"GIT_COMMITTER_NAME=fixture", "GIT_COMMITTER_EMAIL=fixture@example.invalid")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	write := func(path string, body []byte) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	script, err := os.ReadFile("component-candidate.py")
	if err != nil {
		t.Fatal(err)
	}
	deck := t.TempDir()
	helper := filepath.Join(deck, "deploy", "component-candidate.py")
	write(helper, script)
	git(deck, "init", "--quiet")
	git(deck, "add", ".")
	git(deck, "commit", "--quiet", "-m", "Fixture checkout")
	deckSHA := git(deck, "rev-parse", "HEAD")

	source := filepath.Join(t.TempDir(), "private source")
	artifact := []byte("# Reviewed candidate fixture\n")
	write(filepath.Join(source, "a2a.py"), artifact)
	git(source, "init", "--quiet")
	git(source, "add", ".")
	git(source, "commit", "--quiet", "-m", "Reviewed source")
	sha := git(source, "rev-parse", "HEAD")
	write(filepath.Join(source, "a2a.py"), []byte("# Later source\n"))
	git(source, "commit", "--quiet", "-am", "Later source")
	latest := git(source, "rev-parse", "HEAD")
	write(filepath.Join(source, "a2a.py"), []byte("# Dirty source\n"))

	for component, variable := range map[string]string{
		"a2a": "A2A", "tasks": "TASKS", "sdlc": "SDLC", "visual-diff": "VISUAL_DIFF",
	} {
		t.Run(component, func(t *testing.T) {
			scratch := t.TempDir()
			cmd := exec.Command("python3", helper, "prepare", scratch, component, source, sha, "0.2.6")
			out, err := cmd.CombinedOutput()
			if err != nil || !strings.HasPrefix(string(out), "candidate-"+component+"-") {
				t.Fatalf("prepare: %v\n%s", err, out)
			}
			sourceContext := filepath.Join(scratch, "source")
			repo := filepath.Join(sourceContext, "source.git")
			if got := git(repo, "rev-parse", "HEAD"); got != sha {
				t.Fatalf("staged ref = %s, want %s", got, sha)
			}
			if got := git(repo, "show", "HEAD:a2a.py"); got != strings.TrimSpace(string(artifact)) {
				t.Fatalf("staged source = %q", got)
			}
			if err := exec.Command("git", "-C", repo, "cat-file", "-e", latest).Run(); err == nil {
				t.Fatal("the context includes a later commit")
			}
			if remotes := git(repo, "remote"); remotes != "" {
				t.Fatalf("the context contains remotes: %q", remotes)
			}
			var overlay struct {
				Services map[string]struct {
					Build struct {
						Contexts map[string]string `json:"additional_contexts"`
						Args     map[string]string
						Labels   map[string]string
					}
				}
			}
			raw, err := os.ReadFile(filepath.Join(scratch, "compose.json"))
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(raw, &overlay); err != nil {
				t.Fatal(err)
			}
			base := overlay.Services["go-base"].Build
			if base.Contexts[component+"-source"] != sourceContext || len(base.Contexts) != 1 ||
				base.Args["NOISE_"+variable+"_REPO"] != "file:///run/deck-component-source/source.git" ||
				base.Args["NOISE_"+variable+"_REF"] != sha || base.Args["NOISE_"+variable+"_VERSION"] != "0.2.6" ||
				len(base.Args) != 3 {
				t.Fatalf("unexpected build override: %+v", base)
			}
			labels := overlay.Services["app"].Build.Labels
			if labels["com.noisefloor.deck.candidate.deck-sha"] != deckSHA ||
				labels["com.noisefloor.deck.candidate.component-sha"] != sha {
				t.Fatalf("unexpected build identity: %v", labels)
			}
			if component == "a2a" {
				t.Run("buildkit", func(t *testing.T) {
					testComponentCandidateBuildKit(t, sourceContext, sha, artifact)
				})
			}
		})
	}
}

func testComponentCandidateBuildKit(t *testing.T, sourceContext, sha string, artifact []byte) {
	t.Helper()
	if err := exec.Command("docker", "info", "--format", "{{.ServerVersion}}").Run(); err != nil {
		t.Skip("Docker Engine is unavailable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	overlay := filepath.Join(filepath.Dir(sourceContext), "compose.json")
	render := exec.CommandContext(ctx, "docker", "compose",
		"--file", "compose.yaml", "--file", "compose.mempalace.yaml", "--file", "compose.go.yaml",
		"--file", "compose.go-mempalace.yaml", "--file", overlay, "config", "--format", "json")
	render.Dir = ".."
	render.Env = append(os.Environ(), "NOISEDECK_MEMPALACE_HOST_PATH=/unused-component-probe")
	raw, err := render.Output()
	if err != nil {
		t.Fatalf("render candidate Compose build: %v", err)
	}
	var model struct {
		Services map[string]struct {
			Build struct {
				Target   string
				Contexts map[string]string `json:"additional_contexts"`
				Args     map[string]string
			}
		}
	}
	if err := json.Unmarshal(raw, &model); err != nil {
		t.Fatal(err)
	}
	base, app := model.Services["go-base"].Build, model.Services["app"].Build
	if base.Target != "mempalace" || base.Contexts["a2a-source"] != sourceContext ||
		base.Args["NOISE_A2A_REF"] != sha || app.Contexts["deck-base"] != "service:go-base" {
		t.Fatalf("candidate overlay lost the normal app build: base=%+v app=%+v", base, app)
	}
	destination := t.TempDir()
	dockerfile, err := os.ReadFile("../Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	// Read the installed file without exporting the compiler and its base filesystem.
	dockerfile = append(dockerfile, []byte("\nFROM scratch AS component-probe-output\nCOPY --from=a2a-build /out/a2a /a2a\n")...)
	cmd := exec.CommandContext(ctx, "docker", "buildx", "build", "--progress", "plain",
		"--file", "-", "--target", "component-probe-output", "--build-context", "a2a-source="+sourceContext,
		"--build-arg", "NOISE_A2A_REPO=file:///run/deck-component-source/source.git",
		"--build-arg", "NOISE_A2A_REF="+sha, "--output", "type=local,dest="+destination, ".")
	cmd.Dir = ".."
	cmd.Stdin = bytes.NewReader(dockerfile)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("candidate build: %v\n%s", err, out)
	}
	got, err := os.ReadFile(filepath.Join(destination, "a2a"))
	if err != nil || !bytes.Equal(got, artifact) {
		t.Fatalf("candidate payload = %q, %v", got, err)
	}
}

func TestComponentCandidateChecksInstalledVersion(t *testing.T) {
	directory := t.TempDir()
	docker := filepath.Join(directory, "docker")
	body := `#!/bin/sh
set -eu
case "$*" in
  'image inspect deck:candidate-test') printf '%s\n' "$CANDIDATE_INSPECT" ;;
  "run --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev --cap-drop ALL --security-opt no-new-privileges --entrypoint $CANDIDATE_PROBE")
    printf '%s\n' "$CANDIDATE_VERSION" ;;
  *) echo "unexpected Docker call: $*" >&2; exit 1 ;;
esac
`
	if err := os.WriteFile(docker, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ component, command, version string }{
		{"a2a", "/usr/local/bin/a2a sha256:fixture --version", "a2a 1.2.3"},
		{"tasks", "/usr/local/bin/noise sha256:fixture tasks version", "noise-tasks 1.2.3"},
		{"sdlc", "/usr/local/bin/noise sha256:fixture sdlc --version", "1.2.3"},
		{"visual-diff", "/usr/local/bin/noise sha256:fixture visual-diff version", "noise-visual-diff 1.2.3"},
	} {
		t.Run(tc.component, func(t *testing.T) {
			labels := map[string]string{
				"com.noisefloor.deck.candidate.component":         tc.component,
				"com.noisefloor.deck.candidate.component-version": "1.2.3",
				"com.noisefloor.deck.candidate.component-sha":     strings.Repeat("b", 40),
				"com.noisefloor.deck.candidate.deck-sha":          strings.Repeat("a", 40),
			}
			overlay := map[string]any{"services": map[string]any{
				"app": map[string]any{"build": map[string]any{"labels": labels}},
			}}
			raw, err := json.Marshal(overlay)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directory, "compose.json"), raw, 0o600); err != nil {
				t.Fatal(err)
			}
			inspect, err := json.Marshal([]any{map[string]any{
				"Id": "sha256:fixture", "Config": map[string]any{"Labels": labels},
			}})
			if err != nil {
				t.Fatal(err)
			}
			verify := func(version string) ([]byte, error) {
				cmd := exec.Command("python3", "component-candidate.py", "verify", directory, "deck:candidate-test")
				cmd.Env = append(os.Environ(), "PATH="+directory+":"+os.Getenv("PATH"),
					"CANDIDATE_INSPECT="+string(inspect), "CANDIDATE_PROBE="+tc.command, "CANDIDATE_VERSION="+version)
				return cmd.CombinedOutput()
			}
			if out, err := verify(tc.version); err != nil || !strings.Contains(string(out), "reports "+tc.version) {
				t.Fatalf("verify %s: %v\n%s", tc.component, err, out)
			}
			if out, err := verify("unexpected version"); err == nil || !strings.Contains(string(out), "expected") {
				t.Fatalf("accepted a mismatched version: %v\n%s", err, out)
			}
		})
	}
}

func TestLiveSessionComponent(t *testing.T) {
	if out, err := exec.Command("python3", "-B", "test_deck_component.py").CombinedOutput(); err != nil {
		t.Fatalf("session component selection: %v\n%s", err, out)
	}
}
