package deploy

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestUbuntuMirrorPreservesArchivePolicy(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "sources.list.d")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	fixtures := map[string]string{
		"apt-mirrors.txt":               "http://azure.archive.ubuntu.com/ubuntu/\nhttps://archive.ubuntu.com/ubuntu/\n",
		"apt-mirrors-security.txt":      "http://security.ubuntu.com/ubuntu/\n",
		"sources.list":                  "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble main\n",
		"sources.list.d/ubuntu.sources": "Types: deb\nURIs: http://azure.archive.ubuntu.com/ubuntu/ https://security.ubuntu.com/ubuntu/\nSuites: noble noble-updates noble-security\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n",
		"sources.list.d/ports.list":     "deb http://ports.ubuntu.com/ubuntu-ports noble main restricted\n",
		"sources.list.d/ports.sources":  "Types: deb\nURIs: http://ports.ubuntu.com/ubuntu-ports\nSuites: noble noble-updates noble-security\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n",
		"sources.list.d/other.list":     "deb https://deb.nodesource.com/node_24.x nodistro main\ndeb http://archive.ubuntu.com/ubuntu-other noble main\n",
	}
	for name, content := range fixtures {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	for attempt := 0; attempt < 2; attempt++ {
		if out, err := exec.Command("sh", "ubuntu-mirror.sh", root).CombinedOutput(); err != nil {
			t.Fatalf("configure mirror: %v: %s", err, out)
		}
		for name, original := range fixtures {
			got, err := os.ReadFile(filepath.Join(root, name))
			if err != nil {
				t.Fatal(err)
			}
			want := original
			if name != "sources.list.d/other.list" {
				for _, host := range []string{"http://archive.ubuntu.com", "http://azure.archive.ubuntu.com", "https://security.ubuntu.com", "http://ports.ubuntu.com", "https://archive.ubuntu.com", "http://security.ubuntu.com"} {
					want = strings.ReplaceAll(want, host, "https://mirrors.mit.edu")
				}
			}
			if string(got) != want {
				t.Errorf("%s: got %q, want %q", name, got, want)
			}
		}
	}
	configured := make(map[string]string, len(fixtures))
	for name := range fixtures {
		got, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			t.Fatal(err)
		}
		configured[name] = string(got)
	}
	for attempt := 0; attempt < 2; attempt++ {
		if out, err := exec.Command("sh", "ubuntu-mirror.sh", root, "ports").CombinedOutput(); err != nil {
			t.Fatalf("fall back to Ubuntu ports: %v: %s", err, out)
		}
		for name, mirrored := range configured {
			got, err := os.ReadFile(filepath.Join(root, name))
			if err != nil {
				t.Fatal(err)
			}
			want := mirrored
			if name == "sources.list.d/ports.list" || name == "sources.list.d/ports.sources" {
				want = strings.ReplaceAll(fixtures[name], "http://ports.ubuntu.com", "https://ports.ubuntu.com")
			}
			if string(got) != want {
				t.Errorf("%s after ports fallback: got %q, want %q", name, got, want)
			}
		}
	}
}

func TestUbuntuPortsBeforeMirror(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "sources.list")
	const source = "deb http://ports.ubuntu.com/ubuntu-ports noble main\n"
	if err := os.WriteFile(path, []byte(source), 0644); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct{ mode, host string }{
		{"ports", "https://ports.ubuntu.com"},
		{"mit", "https://mirrors.mit.edu"},
	} {
		if out, err := exec.Command("sh", "ubuntu-mirror.sh", root, step.mode).CombinedOutput(); err != nil {
			t.Fatalf("configure %s: %v: %s", step.mode, err, out)
		}
		got, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if want := strings.ReplaceAll(source, "http://ports.ubuntu.com", step.host); string(got) != want {
			t.Fatalf("%s: got %q, want %q", step.mode, got, want)
		}
	}
}

func TestUbuntuArchiveSources(t *testing.T) {
	for _, source := range []struct{ original, want string }{
		{"http://azure.archive.ubuntu.com/ubuntu", "https://archive.ubuntu.com/ubuntu"},
		{"http://archive.ubuntu.com/ubuntu/", "https://archive.ubuntu.com/ubuntu/"},
		{"http://security.ubuntu.com/ubuntu", "https://security.ubuntu.com/ubuntu"},
		{"http://ports.ubuntu.com/ubuntu-ports", "https://ports.ubuntu.com/ubuntu-ports"},
		{"https://mirrors.mit.edu/ubuntu", "https://archive.ubuntu.com/ubuntu"},
		{"https://mirrors.mit.edu/ubuntu-ports", "https://ports.ubuntu.com/ubuntu-ports"},
		{"http://archive.ubuntu.com/ubuntu-other", "http://archive.ubuntu.com/ubuntu-other"},
		{"https://deb.nodesource.com/node_26.x", "https://deb.nodesource.com/node_26.x"},
	} {
		t.Run(source.original, func(t *testing.T) {
			root := t.TempDir()
			path := filepath.Join(root, "sources.list")
			const policy = " noble noble-updates noble-security main universe\n"
			if err := os.WriteFile(path, []byte("deb "+source.original+policy), 0644); err != nil {
				t.Fatal(err)
			}
			for attempt := 0; attempt < 2; attempt++ {
				if out, err := exec.Command("sh", "ubuntu-mirror.sh", root, "ubuntu").CombinedOutput(); err != nil {
					t.Fatalf("configure Ubuntu archives: %v: %s", err, out)
				}
				got, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				if want := "deb " + source.want + policy; string(got) != want {
					t.Fatalf("got %q, want %q", got, want)
				}
			}
		})
	}
}

func TestUbuntuUpdateFallback(t *testing.T) {
	for _, tc := range []struct {
		name, archive, mirror string
		wantSuccess           bool
		attempts              int
	}{
		{"archive available, mirror unavailable", "success", "failure", true, 1},
		{"archive unavailable, mirror available", "failure", "success", true, 2},
		{"both unavailable", "failure", "failure", false, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			const source = "deb http://archive.ubuntu.com/ubuntu noble main\n"
			if err := os.WriteFile(filepath.Join(root, "sources.list"), []byte(source), 0644); err != nil {
				t.Fatal(err)
			}
			const apt = `#!/bin/sh
set -eu
test "$*" = '-o Acquire::Retries=0 -o APT::Update::Error-Mode=any -o Acquire::https::Timeout=30 update'
cat "$APT_TEST_ROOT/sources.list" >>"$APT_TEST_LOG"
if grep -q 'https://archive.ubuntu.com/ubuntu' "$APT_TEST_ROOT/sources.list"; then
  test "$APT_TEST_ARCHIVE" = success
else
  grep -q 'https://mirrors.mit.edu/ubuntu' "$APT_TEST_ROOT/sources.list"
  test "$APT_TEST_MIRROR" = success
fi
`
			if err := os.WriteFile(filepath.Join(root, "apt-get"), []byte(apt), 0755); err != nil {
				t.Fatal(err)
			}
			log := filepath.Join(root, "attempts")
			cmd := exec.Command("sh", "ubuntu-mirror.sh", root, "update")
			cmd.Env = append(os.Environ(), "PATH="+root+string(os.PathListSeparator)+os.Getenv("PATH"),
				"APT_TEST_ROOT="+root, "APT_TEST_LOG="+log, "APT_TEST_ARCHIVE="+tc.archive, "APT_TEST_MIRROR="+tc.mirror)
			out, err := cmd.CombinedOutput()
			if (err == nil) != tc.wantSuccess {
				t.Fatalf("update: %v: %s", err, out)
			}
			attempts, err := os.ReadFile(log)
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Count(string(attempts), "\n"); got != tc.attempts {
				t.Fatalf("got %d update attempts, want %d: %s", got, tc.attempts, attempts)
			}
		})
	}
}
