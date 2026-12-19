#!/usr/bin/env python3
"""Check signed reads against a real, backlogged Codex queue in disposable sessions."""

from __future__ import annotations

import argparse
from contextlib import ExitStack
import hashlib
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from probe_a2a_codex import start_model_server, stop_updater
from probe_a2a_receive import Probe

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "a2a"))
import relay_fixture  # noqa: E402

A2A = "/opt/deck-session/bin/a2a"


def run(env, *args):
    result = subprocess.run(args, env=env, cwd=env["HOME"], capture_output=True,
                            stdin=subprocess.DEVNULL, text=True, timeout=30)
    if result.returncode:
        raise RuntimeError(f"{args[0]} failed: {result.stderr[-500:]}")
    return result.stdout.strip()


def stop_daemon(env):
    try:
        run(env, "codex", "app-server", "daemon", "stop")
    finally:
        stop_updater(Path(env["HOME"]))


def close_server_on_exit(stack, server):
    stack.callback(server.server_close)
    stack.callback(server.shutdown)


def start_peer(stack, root, base, name, hold):
    home = root / name
    home.mkdir()
    session = str(uuid.uuid4())
    env = dict(base, HOME=str(home), NOISEDECK_SESSION_ID=session, A2A_HANDLE=name,
               NOISEDECK_COMPONENT_DIR=str(home / "tools"))
    probe = Probe(name)
    stack.callback(probe.cleanup)
    model, requests = start_model_server(probe, hold)
    close_server_on_exit(stack, model)
    config = home / ".codex"
    config.mkdir()
    settings = config / "config.toml"
    settings.write_text(f"""check_for_update_on_startup = false
model = "probe-model"
model_provider = "probe"
[model_providers.probe]
name = "probe"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
env_key = "PROBE_API_KEY"
[projects."{home}"]
trust_level = "trusted"
""")
    hook = {"type": "command", "command": f"{A2A} hook session-start --harness codex",
            "timeout": 30}
    (config / "hooks.json").write_text(json.dumps({"hooks": {
        "SessionStart": [{"matcher": "*", "hooks": [hook]}]}}))
    run(env, "/usr/local/bin/deck-component", "use", "a2a", str(root / "candidate"))
    if (home / "tools/a2a").read_bytes() != (root / "candidate").read_bytes():
        raise AssertionError("session snapshot does not match the candidate")
    run(env, A2A, "session-label", "--session", session, "--name", name,
        "--project-id", "courier-probe", "--project-name", "courier-probe")
    mux = ["tmux", "-S", base["A2A_TMUX_SOCKETS"], "-f", "/dev/null"]
    variables = [part for key, value in env.items() for part in ("-e", key + "=" + value)]
    stack.callback(stop_daemon, env)
    run(env, *mux, "new-session", "-d", "-s", name, "-x", "160", "-y", "40",
        *variables, "codex", "--dangerously-bypass-approvals-and-sandbox")

    def pane():
        return run(env, *mux, "capture-pane", "-t", name, "-p")

    def send(keys):
        run(env, *mux, "send-keys", "-t", name, keys)
        time.sleep(0.4)

    probe.wait_for(lambda: "Hooks need review" in pane(), 45, "missing hook trust dialog")
    send("Down")
    probe.wait_for(lambda: "› 2. Trust all and continue" in pane(), 10,
                   "trust option was not selected")
    send("Enter")
    probe.wait_for(lambda: "hooks.state" in settings.read_text(), 45, "hook was not trusted")
    probe.wait_for(lambda: "Ask Codex" in pane(), 45, "missing input after hook trust")
    send("bootstrap")
    send("Enter")
    probe.wait_for(lambda: any(requests.glob("*.json")), 45, "no bootstrap request")
    return env, probe, requests


def exercise(root, alice, bob, probe, requests, hold):
    state = root / "state" / f"courier-{socket.gethostname()}.json"

    def sweep():
        run(bob, A2A, "courier", "--once")
        return json.loads(state.read_text())

    sweep()  # Prime before sending. A new courier ignores historical traffic.
    opened = run(alice, A2A, "chat", "bob", "fixture-invitation")
    chat = re.search(r"chat-[0-9a-f]+", opened)
    if not chat:
        raise AssertionError("no invitation")
    sweep()
    run(alice, A2A, "reply", chat[0], "fixture-follow-up")
    delivered = sweep()
    if len(delivered.get("codex_submissions", {})) != 2 or len(delivered["nudgable"]) != 2:
        raise AssertionError("expected two native submissions")
    # Age only this fixture's two deliveries to exercise the five-minute path.
    for item in delivered["nudgable"].values():
        item["delivered_at"] -= 305
    state.write_text(json.dumps(delivered))
    queued = sweep()["codex_submissions"]
    threads = {receipt["thread"] for receipt in queued.values()}
    if len(queued) != 4 or len(threads) != 1:
        raise AssertionError("expected both originals and two reminders on one thread")
    run(bob, "codex", "queue", "--thread", threads.pop(), "--message", "keep-control")
    history = run(bob, A2A, "read", chat[0])
    if not all(token in history for token in ("fixture-invitation", "fixture-follow-up")):
        raise AssertionError("read did not recover both messages")
    for _ in range(2):
        settled = sweep()
        if settled.get("codex_submissions") or settled.get("nudgable"):
            raise AssertionError("read submissions still tracked after courier restart")

    def received(text):
        return any(text in path.read_bytes() for path in requests.glob("*.json"))

    if received(b"keep-control"):
        raise AssertionError("the control bypassed the held turn")
    hold.set()
    probe.wait_for(lambda: received(b"keep-control"), 60, "unrelated queued input was lost")
    if any(received(text) for text in (b"fixture-invitation", b"fixture-follow-up", b"reminder:")):
        raise AssertionError("a stale notification reached the model")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path, help="trusted standalone A2A Python file")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="deck-courier-", dir="/tmp") as directory, ExitStack() as stack:
        root = Path(directory)
        source = args.candidate.read_bytes()
        (root / "candidate").write_bytes(source)
        print("A2A sha256=" + hashlib.sha256(source).hexdigest(), flush=True)

        class ChatHandler(relay_fixture.Handler):
            relay = relay_fixture.Relay(chat=True)

        relay = ThreadingHTTPServer(("127.0.0.1", 0), ChatHandler)
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        close_server_on_exit(stack, relay)
        env = dict(PATH="/opt/deck-session/bin:" + os.environ["PATH"], HOME=directory,
                   TMPDIR=directory, TERM="xterm-256color", PROBE_API_KEY="dummy",
                   A2A_STREAM="courier-test", A2A_NO_COURIER="1", A2A_MCP_TOKEN="",
                   A2A_MCP_URL=f"http://127.0.0.1:{relay.server_port}/mcp",
                   A2A_TMUX_SOCKETS=str(root / "mux"), A2A_STATE_DIR=str(root / "state"))
        run(env, "/usr/bin/python3", str(root / "candidate"), "key", "init")
        hold = threading.Event()
        try:
            alice, _, _ = start_peer(stack, root, env, "alice", hold)
            bob, probe, requests = start_peer(stack, root, env, "bob", hold)
            exercise(root, alice, bob, probe, requests, hold)
        finally:
            hold.set()
            subprocess.run(["tmux", "-S", env["A2A_TMUX_SOCKETS"], "kill-server"],
                           env=env, capture_output=True, timeout=15)
    print("PASS: read removed two original notifications and two reminders, control delivered")


if __name__ == "__main__":
    main()
