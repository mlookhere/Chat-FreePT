#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from chatfreept_control import fail, issue_number_from_branch, load_config, output, repository_name, shell


def gh(config: dict[str, Any], *args: str, capture: bool = False) -> str:
    command = ["gh", *args, "--repo", repository_name(config)]
    if capture:
        return output(command)
    shell(command)
    return ""


def issue_from_pr(pr: dict[str, Any], config: dict[str, Any]) -> int | None:
    base = pr["baseRefName"]
    head = pr["headRefName"]
    branches = config["branches"]
    refs = set(re.findall(r"\b(?:Refs|Fixes|Closes)\s+#([1-9][0-9]*)\b", pr.get("body") or "", re.IGNORECASE))
    if len(refs) != 1:
        return None
    issue = int(next(iter(refs)))
    if issue == config["control_number"]:
        return None
    if base == branches["integration"]:
        number = issue_number_from_branch(head, config["worktrees"]["branch_prefix"])
        return issue if number == issue else None
    if base == branches["production"] and head == branches["integration"]:
        return issue
    return None


def current_closed_pr(event: dict[str, Any], config: dict[str, Any]) -> dict[str, Any] | None:
    if event["repository"]["full_name"] != repository_name(config):
        fail("closure event belongs to a different repository")
    pr = event["pull_request"]
    if pr["head"]["repo"]["full_name"] != repository_name(config):
        return None
    details = json.loads(gh(
        config, "pr", "view", str(pr["number"]), "--json",
        "number,state,headRefName,baseRefName,headRefOid,isCrossRepository,body,url", capture=True,
    ))
    expected = {
        "number": pr["number"],
        "headRefName": pr["head"]["ref"],
        "baseRefName": pr["base"]["ref"],
        "headRefOid": pr["head"]["sha"],
        "isCrossRepository": False,
        "state": "MERGED" if pr.get("merged") is True else "CLOSED",
    }
    if any(details.get(key) != value for key, value in expected.items()):
        print("PR state changed since closure; stale event skipped.")
        return None
    return details


def set_state(config: dict[str, Any], issue: int, target: str, comment: str) -> None:
    details = json.loads(gh(config, "issue", "view", str(issue), "--json", "state,labels", capture=True))
    if details.get("state") != "OPEN":
        print(f"Issue #{issue} is not open; state transition skipped.")
        return
    current = {item["name"] for item in details.get("labels", [])}
    state_labels = set(config["github"]["state_labels"])
    command = ["issue", "edit", str(issue)]
    for label in sorted((current & state_labels) - {target}):
        command.extend(["--remove-label", label])
    if target not in current:
        command.extend(["--add-label", target])
    if len(command) > 3:
        gh(config, *command)
        gh(config, "issue", "comment", str(issue), "--body", comment)
    print(f"Issue #{issue} moved to {target}.")


def main() -> int:
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    if event.get("action") != "closed":
        print("No closed pull request event; nothing to do.")
        return 0
    config = load_config()
    pr = current_closed_pr(event, config)
    if pr is None:
        return 0
    issue = issue_from_pr(pr, config)
    if issue is None:
        print("No matching controlling Issue; state transition skipped.")
        return 0
    target = "state:release-ready" if pr["state"] == "MERGED" else "state:active"
    outcome = "merged" if pr["state"] == "MERGED" else "closed without merge"
    comment = (
        f"PR [#{pr['number']}]({pr['url']}) {outcome} into `{pr['baseRefName']}`. "
        "Release and acceptance remain subject to the existing gates."
    )
    set_state(config, issue, target, comment)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
