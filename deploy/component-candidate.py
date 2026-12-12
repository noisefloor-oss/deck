#!/usr/bin/env python3
"""Stage one reviewed component for a private Deck image build."""

import argparse
import json
from pathlib import Path
import re
import subprocess
from uuid import uuid4


DECK = Path(__file__).resolve().parent.parent
LABEL = "com.noisefloor.deck.candidate."
COMPONENTS = {
    "a2a": ("A2A", ("/usr/local/bin/a2a", "--version"), "a2a "),
    "tasks": ("TASKS", ("/usr/local/bin/noise", "tasks", "version"), "noise-tasks "),
    "sdlc": ("SDLC", ("/usr/local/bin/noise", "sdlc", "--version"), ""),
    "visual-diff": ("VISUAL_DIFF", ("/usr/local/bin/noise", "visual-diff", "version"), "noise-visual-diff "),
}


def output(*command):
    return subprocess.check_output(command, text=True).strip()


def git(repo, *args):
    return output("git", "-C", str(repo), *args)


def prepare(args):
    if not re.fullmatch(r"[0-9a-f]{40}", args.commit):
        raise SystemExit("Component commit must be a full 40-character Git SHA.")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?", args.version):
        raise SystemExit("Component version must be the version reported by its CLI.")
    if not args.source.is_absolute() or not args.source.is_dir():
        raise SystemExit("Component source must be an absolute path to a local Git checkout.")
    if git(args.source, "rev-parse", "--verify", args.commit + "^{commit}") != args.commit:
        raise SystemExit("Component SHA must identify a commit.")
    if git(DECK, "status", "--porcelain"):
        raise SystemExit("Build a component candidate from a clean Deck checkout.")
    deck_commit = git(DECK, "rev-parse", "HEAD")

    context = args.directory / "source"
    repo = context / "source.git"
    repo.mkdir(parents=True)
    git(repo, "init", "--quiet", "--bare", "--template=", "--initial-branch=candidate")
    git(repo, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--depth=1",
        args.source.resolve().as_uri(), args.commit)
    if git(repo, "rev-parse", "FETCH_HEAD") != args.commit:
        raise SystemExit("The staged component commit does not match the requested SHA.")
    git(repo, "update-ref", "HEAD", args.commit)
    (repo / "FETCH_HEAD").unlink()  # Leave the operator's checkout path out of the build context.

    variable, _, _ = COMPONENTS[args.component]
    labels = {
        LABEL + "component": args.component,
        LABEL + "component-sha": args.commit,
        LABEL + "component-version": args.version,
        LABEL + "deck-sha": deck_commit,
    }
    overlay = {"services": {
        "go-base": {"build": {
            "additional_contexts": {f"{args.component}-source": str(context)},
            "args": {
                f"NOISE_{variable}_REPO": "file:///run/deck-component-source/source.git",
                f"NOISE_{variable}_REF": args.commit,
                f"NOISE_{variable}_VERSION": args.version,
            },
        }},
        "app": {"build": {"labels": labels}},
    }}
    (args.directory / "compose.json").write_text(json.dumps(overlay) + "\n")
    print(f"candidate-{args.component}-{args.commit[:12]}-{uuid4().hex[:12]}")


def verify(args):
    overlay = json.loads((args.directory / "compose.json").read_text())
    labels = overlay["services"]["app"]["build"]["labels"]
    component = labels[LABEL + "component"]
    expected_version = labels[LABEL + "component-version"]
    _, (executable, *flags), prefix = COMPONENTS[component]
    image, = json.loads(output("docker", "image", "inspect", args.image))
    actual_labels = image["Config"].get("Labels") or {}
    if any(actual_labels.get(key) != value for key, value in labels.items()):
        raise SystemExit("Candidate image labels do not match the requested Deck and component commits.")
    version = output(
        "docker", "run", "--rm", "--network", "none", "--read-only",
        "--tmpfs", "/tmp:rw,nosuid,nodev", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--entrypoint", executable, image["Id"], *flags,
    )
    if version != prefix + expected_version:
        raise SystemExit(f"Candidate image reports {version!r}, expected {prefix + expected_version!r}.")
    print(f"{args.image} ({image['Id']}) reports {version}.")
    print(f"Deck commit {labels[LABEL + 'deck-sha']}")
    print(f"{component} commit {labels[LABEL + 'component-sha']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True)
    stage = commands.add_parser("prepare")
    stage.add_argument("directory", type=Path)
    stage.add_argument("component", choices=COMPONENTS)
    stage.add_argument("source", type=Path)
    stage.add_argument("commit")
    stage.add_argument("version")
    stage.set_defaults(run=prepare)
    smoke = commands.add_parser("verify")
    smoke.add_argument("directory", type=Path)
    smoke.add_argument("image")
    smoke.set_defaults(run=verify)
    args = parser.parse_args()
    try:
        args.run(args)
    except subprocess.CalledProcessError as exc:
        raise SystemExit(f"Candidate {args.run.__name__} failed with exit code {exc.returncode}.") from exc


if __name__ == "__main__":
    main()
