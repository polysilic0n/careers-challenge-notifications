#!/usr/bin/env python3
"""PreToolUse hook (Edit|Write): block edits to Teton's existing grading files (invariant I17).

New files beside them are allowed, and so is load_harness/submit.py (the documented JSONL patch).
Exit 2 blocks the tool call and shows the reason to Claude.
"""
import json
import os
import sys

PROTECTED_DIRS = ("mock_gateway/", "eval/", "load_harness/")
ALLOWED = {"load_harness/submit.py"}

try:
    data = json.load(sys.stdin)
except Exception:
    print("protect-grader: could not read hook input; blocking to be safe", file=sys.stderr)
    sys.exit(2)

path = (data.get("tool_input") or {}).get("file_path") or ""
root = os.environ.get("CLAUDE_PROJECT_DIR") or data.get("cwd") or os.getcwd()
rel = os.path.relpath(os.path.abspath(os.path.join(root, path)), root).replace(os.sep, "/")

if rel in ALLOWED or not rel.startswith(PROTECTED_DIRS):
    sys.exit(0)

if os.path.exists(os.path.join(root, rel)):
    print(
        f"Blocked: {rel} is one of Teton's grading files (invariant I17). "
        "Add a new file next to it instead of editing it.",
        file=sys.stderr,
    )
    sys.exit(2)

sys.exit(0)
