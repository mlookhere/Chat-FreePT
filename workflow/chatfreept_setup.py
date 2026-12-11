"""Read-only setup preflight for an existing protected Chat FreePT repository."""

from __future__ import annotations

import argparse
import json
from typing import Any
from urllib.parse import quote

from chatfreept_checks import protected_names
from chatfreept_control import fail, load_config, output, read_control_issue, repository_name


def protection_failures(rule: dict[str, Any], policy: dict[str, Any]) -> list[str]:
    failures = []
    try:
        if set(protected_names(rule)) != set(policy["required_checks"]):
            failures.append("required checks differ from configured policy")
    except (ValueError, TypeError) as exc:
        failures.append(str(exc))
    checks = rule.get("required_status_checks") or {}
    reviews = rule.get("required_pull_request_reviews") or {}
    if checks.get("strict") is not True:
        failures.append("strict status checks are not enabled")
    if rule.get("enforce_admins", {}).get("enabled") is not True:
        failures.append("administrator enforcement is not enabled")
    if reviews.get("required_approving_review_count", -1) < policy["required_approving_reviews"]:
        failures.append("required approval count is below policy")
    for key in ("allow_force_pushes", "allow_deletions"):
        if rule.get(key, {}).get("enabled") is not False:
            failures.append(f"{key} must be disabled")
    if rule.get("required_conversation_resolution", {}).get("enabled") is not True:
        failures.append("conversation resolution is not required")
    return failures


def verify(config: dict[str, Any]) -> str:
    repo = repository_name(config)
    read_control_issue(config)
    for kind in ("integration", "production"):
        branch = config["branches"][kind]
        route = f"repos/{repo}/branches/{quote(branch, safe='')}/protection"
        rule = json.loads(output(["gh", "api", route]))
        failures = protection_failures(rule, config["github"]["branch_protection"][kind])
        if failures:
            fail(f"{branch}: " + "; ".join(failures))
    return repo


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true", required=True)
    parser.parse_args()
    print(verify(load_config()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
