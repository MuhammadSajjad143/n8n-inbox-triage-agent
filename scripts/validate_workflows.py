#!/usr/bin/env python3
"""Static validation for the n8n workflow JSON files in this repo.

Checks (per workflow file):
  1.  File parses as JSON and has the required top-level keys.
  2.  Node names and IDs are unique.
  3.  Every connection (source and target) references an existing node.
  4.  Every $('Node Name') expression reference points to an existing node.
  5.  IF nodes have both a true and a false output wired.
  6.  Every node configured with onError=continueErrorOutput actually has its
      error output (main[1]) connected.
  7.  External-call nodes (HTTP/Sheets/Slack/Gmail actions) have retryOnFail.
  8.  No hardcoded secrets (API keys, tokens) anywhere in the file.
  9.  No credential IDs are baked into the export (portability).

Exit code 0 = all checks passed, 1 = at least one failure.
"""
import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
WORKFLOW_FILES = [
    REPO / "workflows" / "inbox-triage-agent.json",
    REPO / "workflows" / "error-handler.json",
]

SECRET_PATTERNS = [
    (r"sk-ant-[A-Za-z0-9\-_]{10,}", "Anthropic API key"),
    (r"sk-[A-Za-z0-9]{32,}", "OpenAI-style API key"),
    (r"xox[bpoas]-[A-Za-z0-9\-]{10,}", "Slack token"),
    (r"AIza[0-9A-Za-z\-_]{30,}", "Google API key"),
    (r"ya29\.[0-9A-Za-z\-_]+", "Google OAuth token"),
    (r"-----BEGIN [A-Z ]*PRIVATE KEY-----", "Private key"),
    (r"ghp_[A-Za-z0-9]{30,}", "GitHub token"),
]

EXTERNAL_CALL_TYPES = {
    "n8n-nodes-base.httpRequest",
    "n8n-nodes-base.googleSheets",
    "n8n-nodes-base.slack",
    "n8n-nodes-base.gmail",
}

NON_EXECUTING_TYPES = {"n8n-nodes-base.stickyNote"}

failures = []
passes = []


def ok(msg):
    passes.append(msg)


def fail(msg):
    failures.append(msg)


def check_workflow(path: Path):
    label = path.name
    try:
        raw = path.read_text(encoding="utf-8")
        wf = json.loads(raw)
    except Exception as e:  # noqa: BLE001
        fail(f"{label}: does not parse as JSON ({e})")
        return
    ok(f"{label}: valid JSON")

    for key in ("name", "nodes", "connections"):
        if key not in wf:
            fail(f"{label}: missing top-level key '{key}'")
    nodes = wf.get("nodes", [])
    connections = wf.get("connections", {})

    # -- uniqueness ---------------------------------------------------------
    names = [n["name"] for n in nodes]
    ids = [n["id"] for n in nodes]
    if len(names) != len(set(names)):
        fail(f"{label}: duplicate node names")
    else:
        ok(f"{label}: {len(names)} node names unique")
    if len(ids) != len(set(ids)):
        fail(f"{label}: duplicate node ids")

    name_set = set(names)
    exec_nodes = {n["name"]: n for n in nodes if n["type"] not in NON_EXECUTING_TYPES}

    # -- connection integrity ----------------------------------------------
    conn_ok = True
    for src, outputs in connections.items():
        if src not in name_set:
            fail(f"{label}: connection source '{src}' is not a node")
            conn_ok = False
        for groups in outputs.values():
            for group in groups:
                for target in group:
                    if target["node"] not in name_set:
                        fail(f"{label}: connection target '{target['node']}' is not a node")
                        conn_ok = False
    if conn_ok:
        ok(f"{label}: all connections reference existing nodes")

    # every executing node except terminals should appear somewhere
    targets = {
        t["node"]
        for outputs in connections.values()
        for groups in outputs.values()
        for group in groups
        for t in group
    }
    trigger_types = {"n8n-nodes-base.gmailTrigger", "n8n-nodes-base.errorTrigger"}
    for n in exec_nodes.values():
        if n["type"] in trigger_types:
            continue
        if n["name"] not in targets:
            fail(f"{label}: node '{n['name']}' has no incoming connection")

    # -- $('...') expression references -------------------------------------
    refs = set(re.findall(r"\$\('([^']+)'\)", raw))
    bad_refs = refs - name_set
    if bad_refs:
        fail(f"{label}: expression references to unknown nodes: {sorted(bad_refs)}")
    else:
        ok(f"{label}: {len(refs)} distinct $('...') references all resolve")

    # -- IF nodes wired on both outputs -------------------------------------
    for n in exec_nodes.values():
        if n["type"] == "n8n-nodes-base.if":
            outs = connections.get(n["name"], {}).get("main", [])
            if len(outs) < 2 or not outs[0] or not outs[1]:
                fail(f"{label}: IF node '{n['name']}' does not have both outputs wired")
            else:
                ok(f"{label}: IF node '{n['name']}' has true+false outputs wired")

    # -- error outputs wired -------------------------------------------------
    for n in exec_nodes.values():
        if n.get("onError") == "continueErrorOutput":
            outs = connections.get(n["name"], {}).get("main", [])
            if len(outs) < 2 or not outs[1]:
                fail(f"{label}: '{n['name']}' uses continueErrorOutput but error output is not connected")
            else:
                ok(f"{label}: '{n['name']}' error output wired")

    # -- retries on external calls ------------------------------------------
    for n in exec_nodes.values():
        if n["type"] in EXTERNAL_CALL_TYPES:
            if not n.get("retryOnFail"):
                fail(f"{label}: external-call node '{n['name']}' has no retryOnFail")
            else:
                ok(f"{label}: '{n['name']}' retries enabled "
                   f"({n.get('maxTries', '?')}x / {n.get('waitBetweenTries', '?')}ms)")

    # -- secrets --------------------------------------------------------------
    secret_hit = False
    for pattern, what in SECRET_PATTERNS:
        if re.search(pattern, raw):
            fail(f"{label}: possible hardcoded secret ({what})")
            secret_hit = True
    if not secret_hit:
        ok(f"{label}: no hardcoded secrets found")

    # -- credential portability ----------------------------------------------
    cred_ids = [
        n["name"] for n in nodes
        if any(isinstance(c, dict) and c.get("id") for c in (n.get("credentials") or {}).values())
    ]
    if cred_ids:
        fail(f"{label}: nodes carry instance-specific credential IDs: {cred_ids}")
    else:
        ok(f"{label}: no instance-specific credential IDs (portable export)")


def main():
    for path in WORKFLOW_FILES:
        if not path.exists():
            fail(f"missing file: {path}")
            continue
        check_workflow(path)

    print("\n=== PASSED ===")
    for msg in passes:
        print(f"  [ok] {msg}")
    if failures:
        print("\n=== FAILED ===")
        for msg in failures:
            print(f"  [FAIL] {msg}")
        print(f"\n{len(failures)} failure(s), {len(passes)} passing check(s)")
        sys.exit(1)
    print(f"\nAll {len(passes)} checks passed.")


if __name__ == "__main__":
    main()
