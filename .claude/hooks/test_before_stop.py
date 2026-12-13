#!/usr/bin/env python3
"""Stop hook: when Claude finishes a turn, run the unit tests; if they fail, send Claude back to fix them.

Does nothing until package.json has a "test" script (that arrives in WI-01).
Runs at most once per stop, so a test that can't pass (say, the database is down) never loops.
"""
import json
import os
import subprocess
import sys

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

if data.get("stop_hook_active"):
    sys.exit(0)

root = os.environ.get("CLAUDE_PROJECT_DIR") or data.get("cwd") or os.getcwd()
pkg = os.path.join(root, "package.json")
try:
    with open(pkg) as f:
        if "test" not in (json.load(f).get("scripts") or {}):
            sys.exit(0)
except (OSError, ValueError):
    sys.exit(0)

result = subprocess.run(
    ["npm", "test", "--silent"], cwd=root, capture_output=True, text=True, timeout=300
)
if result.returncode == 0:
    sys.exit(0)

tail = (result.stdout + result.stderr)[-3000:]
print(f"Unit tests are failing. Fix them before finishing.\n\n{tail}", file=sys.stderr)
sys.exit(2)
