"""Run from the repository root. Check the index even for force-added ignored files."""
import os
import subprocess
import sys

ALLOWED = {"README.md", "AGENTS.md", "DESIGN.md"}


def main():
    paths = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]
    )
    invalid = []
    for raw in paths.split(b"\0"):
        path = os.fsdecode(raw)
        lower = path.casefold()
        if (lower.endswith(".md") and path not in ALLOWED) or "/docs/evidence/" in "/" + lower:
            invalid.append(path)
    if invalid:
        print("Move documentation to the Multica knowledge base and QA evidence to issue attachments:",
              *sorted(invalid), sep="\n", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
