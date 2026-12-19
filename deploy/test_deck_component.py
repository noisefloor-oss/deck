import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

DEPLOY = Path(__file__).resolve().parent


class SessionToolTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.env = dict(PATH="/usr/bin:/bin", NOISEDECK_SESSION_ID="one",
                        NOISEDECK_COMPONENT_DIR=str(self.root / "first"))
        self.tool = self.root / "deck-component"
        # Stand in for the immutable image paths, including the fallback CLI.
        bundled = self.root / "bundled"
        bundled.mkdir()
        self.tool.write_text((DEPLOY / "deck-component").read_text().replace(
            "/usr/local/bin/", str(bundled) + "/"))
        self.tool.chmod(0o755)
        for name in ("a2a", "noise", "noise-tasks"):
            (self.root / name).symlink_to(self.tool)
            original = bundled / name
            original.write_text('print("bundled")' if name == "a2a" else
                                '#!/bin/sh\necho "bundled $*"\n')
            original.chmod(0o755)
        self.source = self.root / "candidate file"

    def invoke(self, *args, env=None, stdin="", success=True):
        result = subprocess.run([self.root / args[0], *args[1:]], env=env or self.env,
                                input=stdin, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode == 0, success, result)
        return result.stdout.strip()

    def test_hook_and_cli_use_the_same_snapshot(self):
        self.source.write_text("""
import os, sys
assert os.environ['A2A_NO_COURIER'] == '1'
if sys.argv[1] == '--version':
    print('a2a 0.2.7')
else:
    print(*sys.argv[1:], sys.stdin.read())
""")
        checksum = hashlib.sha256(self.source.read_bytes()).hexdigest()
        self.assertIn(checksum, self.invoke("deck-component", "use", "a2a", self.source))
        self.source.write_text('print("noise-tasks 2.0.0")')
        self.invoke("deck-component", "use", "a2a", self.source, success=False)
        self.assertIn(checksum, self.invoke("deck-component", "status"))
        hook = self.root / "hook"
        hook.write_text((DEPLOY / "mempalace/hooks/a2a-hook.sh").read_text().replace(
            "/opt/deck-session/bin/a2a", str(self.root / "a2a")))
        hook.chmod(0o755)
        self.assertEqual(self.invoke("hook", "prompt", "kimi", stdin="{}"), "hook prompt --harness kimi {}")
        self.assertEqual(self.invoke("a2a", "inbox"), "inbox")
        other = dict(self.env, NOISEDECK_SESSION_ID="two", NOISEDECK_COMPONENT_DIR=str(self.root / "second"))
        self.assertEqual(self.invoke("a2a", "inbox", env=other), "bundled")
        self.invoke("deck-component", "reset", "a2a")
        self.assertEqual(self.invoke("a2a", "inbox"), "bundled")

    def test_only_selected_plugins_are_routed(self):
        for tool, version in (("tasks", "noise-tasks 1.0.0"), ("sdlc", "2.0.0"),
                              ("visual-diff", "noise-visual-diff 3.0.0")):
            self.source.write_text(f"""#!/bin/sh
case "$1" in
  version|--version) echo "{version}" ;;
  *) echo "{tool} $# $1" ;;
esac
""")
            self.invoke("deck-component", "use", tool, self.source)
            self.assertEqual(self.invoke("noise", tool, "one argument"), f"{tool} 1 one argument")
        self.assertEqual(self.invoke("noise-tasks", "list"), "tasks 1 list")
        self.assertEqual(self.invoke("noise", "deck", "version"), "bundled deck version")
        self.invoke("deck-component", "reset", "tasks")
        self.assertEqual(self.invoke("noise", "tasks", "list"), "bundled tasks list")

    def test_doctor_checks_the_callers_path_without_running_candidates(self):
        self.invoke("deck-component", "doctor", success=False)
        marker = self.root / "ran"
        self.source.write_text(f'from pathlib import Path\nPath({str(marker)!r}).touch()\nprint("a2a 0.2.9")')
        self.invoke("deck-component", "use", "a2a", self.source)
        marker.unlink()
        bundled = str(self.root / "bundled")
        wrong = dict(self.env, PATH=bundled + ":" + str(self.root))
        report = self.invoke("deck-component", "doctor", "a2a", env=wrong, success=False)
        self.assertIn(bundled + "/a2a (bypass)", report)
        right = dict(self.env, PATH=str(self.root) + ":" + bundled)
        report = self.invoke("deck-component", "doctor", env=right)
        self.assertIn(hashlib.sha256(self.source.read_bytes()).hexdigest(), report)
        self.assertIn(str(self.root / "a2a") + " (wrapper)", report)
        self.invoke("deck-component", "doctor", "tasks", env=right, success=False)
        missing = dict(self.env, PATH=bundled + "/missing")
        self.assertIn("missing", self.invoke("deck-component", "doctor", env=missing, success=False))
        self.assertFalse(marker.exists())

    def test_doctor_requires_both_tasks_entry_points(self):
        self.source.write_text('#!/bin/sh\necho "noise-tasks 1.0.0"\n')
        self.invoke("deck-component", "use", "tasks", self.source)
        env = dict(self.env, PATH=str(self.root) + ":" + str(self.root / "bundled"))
        self.invoke("deck-component", "doctor", "tasks", env=env)
        (self.root / "noise-tasks").unlink()
        report = self.invoke("deck-component", "doctor", env=env, success=False)
        self.assertIn("bundled/noise-tasks (bypass)", report)
        self.assertIn("noise (wrapper)", report)
        snapshot = self.root / "first" / "tasks"
        snapshot.unlink()
        snapshot.symlink_to(self.source)
        self.assertIn("invalid snapshot", self.invoke("deck-component", "doctor", env=env, success=False))

    def test_missing_session_or_symlink_refuses_selection(self):
        self.invoke("deck-component", "reset", "tasks", env={"PATH": "/usr/bin:/bin"}, success=False)
        (self.root / "first").symlink_to(self.root)
        self.invoke("deck-component", "reset", "a2a", success=False)
        self.assertTrue((self.root / "a2a").exists())


if __name__ == "__main__":
    unittest.main()
