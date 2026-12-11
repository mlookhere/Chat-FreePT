"""Regression checks for the migrated CI and live metadata contracts."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import chatfreept_control as control
import chatfreept_setup as setup
import handle_pr_state as closure
import validate_pr
import self_test
from check_workflow_policy import RULES
from chatfreept_checks import reconcile
from chatfreept_contract import check_stage_entries

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ci"))
from run import stage_commands  # noqa: E402


class StageTests(unittest.TestCase):
    def test_empty_or_invalid_groups_fail(self) -> None:
        for groups in ([], ["missing"], ["unit"], [None], [{}]):
            with self.subTest(groups=groups):
                config = {"stages": {"pr": groups}, "commands": {"unit": [" "]}}
                with self.assertRaises(SystemExit):
                    stage_commands("pr", config)

    def test_valid_groups_keep_order(self) -> None:
        config = {
            "stages": {"fast": ["quality", "unit"]},
            "commands": {"unit": ["first", "second"]},
        }
        self.assertEqual(
            stage_commands("fast", config),
            [("quality", "__QUALITY__"), ("unit", "first"), ("unit", "second")],
        )

    def test_invalid_bootstrap_group_fails(self) -> None:
        self.assertTrue(check_stage_entries("bootstrap-ci", ["bootstrap_ci"], {}))


class MetadataTests(unittest.TestCase):
    def setUp(self) -> None:
        self.event = {
            "repository": {"full_name": validate_pr.REPOSITORY},
            "pull_request": {
                "number": 1,
                "body": "Old text",
                "head": {"ref": "work/1-task", "sha": "a" * 40},
                "base": {"ref": "dev"},
            },
        }
        self.details = {
            "number": 1,
            "headRefOid": "a" * 40,
            "headRefName": "work/1-task",
            "baseRefName": "dev",
            "state": "OPEN",
            "body": "Refs #1",
        }

    def test_current_body_is_used(self) -> None:
        with patch.object(validate_pr, "gh_json", return_value=self.details):
            result = validate_pr.read_current_pr(self.event)
        self.assertEqual(result["body"], "Refs #1")

    def test_mismatched_revision_or_closed_pr_fails(self) -> None:
        for key, value in (
            ("number", 2),
            ("headRefOid", "b" * 40),
            ("headRefName", "work/2-other"),
            ("baseRefName", "main"),
            ("state", "CLOSED"),
        ):
            with self.subTest(key=key):
                changed = {**self.details, key: value}
                with patch.object(validate_pr, "gh_json", return_value=changed):
                    with self.assertRaises(SystemExit):
                        validate_pr.read_current_pr(self.event)

    def test_foreign_repository_fails_before_query(self) -> None:
        self.event["repository"] = {"full_name": "other/repository"}
        with patch.object(validate_pr, "gh_json") as query:
            with self.assertRaises(SystemExit):
                validate_pr.read_current_pr(self.event)
            query.assert_not_called()


class CheckEvidenceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.head = "a" * 40
        self.names = ["PR metadata", "Fast deterministic gates"]
        self.project = {
            "repository": validate_pr.REPOSITORY,
            "branches": {"integration": "dev", "production": "main"},
            "required_checks": {"integration": self.names},
        }
        self.evidence = {
            "repository": validate_pr.REPOSITORY,
            "base_branch": "dev",
            "head_sha": self.head,
            "observed_head_sha": self.head,
            "event_head_sha": self.head,
            "event": "pull_request",
            "protection": {
                "branch": "dev",
                "protected": True,
                "required_status_checks": {"contexts": self.names, "checks": []},
            },
            "workflow_runs": {
                "total_count": 1,
                "workflow_runs": [
                    {
                        "id": 1,
                        "workflow_id": 100,
                        "run_number": 1,
                        "run_attempt": 1,
                        "head_sha": self.head,
                        "event": "pull_request",
                        "status": "completed",
                        "conclusion": "success",
                    }
                ],
            },
            "jobs": {
                "total_count": len(self.names),
                "jobs": [
                    {
                        "name": name,
                        "run_id": 1,
                        "run_attempt": 1,
                        "head_sha": self.head,
                        "status": "completed",
                        "conclusion": "success",
                    }
                    for name in self.names
                ],
            },
        }

    def test_verified_required_checks_pass(self) -> None:
        self.assertTrue(reconcile(self.evidence, self.project)["mergeable"])

    def test_stale_or_foreign_evidence_fails(self) -> None:
        for key, value in (
            ("repository", "other/repository"),
            ("observed_head_sha", "b" * 40),
            ("event_head_sha", "b" * 40),
        ):
            with self.subTest(key=key):
                facts = {**self.evidence, key: value}
                self.assertFalse(reconcile(facts, self.project)["mergeable"])

    def test_missing_or_unprotected_evidence_fails(self) -> None:
        for key, value in (
            ("jobs", {"total_count": 0, "jobs": []}),
            ("workflow_runs", {"total_count": 0, "workflow_runs": []}),
            ("protection", {}),
        ):
            with self.subTest(key=key):
                facts = {**self.evidence, key: value}
                self.assertFalse(reconcile(facts, self.project)["mergeable"])

    def test_required_job_must_complete_successfully(self) -> None:
        job = self.evidence["jobs"]["jobs"][0]
        for status, conclusion in (
            ("queued", None),
            ("in_progress", None),
            ("completed", "failure"),
            ("completed", "skipped"),
            ("completed", "cancelled"),
        ):
            with self.subTest(status=status, conclusion=conclusion):
                job.update(status=status, conclusion=conclusion)
                self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])

    def test_duplicate_required_jobs_fail(self) -> None:
        jobs = self.evidence["jobs"]
        jobs["jobs"].append(dict(jobs["jobs"][0]))
        jobs["total_count"] += 1
        self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])

    def test_incomplete_pagination_fails(self) -> None:
        self.evidence["jobs"]["total_count"] += 1
        self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])

    def add_new_run(self, status: str, conclusion: str | None) -> None:
        runs = self.evidence["workflow_runs"]
        runs["workflow_runs"].insert(
            0, dict(runs["workflow_runs"][0], id=2, run_number=2, status=status, conclusion=conclusion)
        )
        runs["total_count"] += 1
        jobs = self.evidence["jobs"]
        jobs["jobs"].extend(
            [dict(job, run_id=2, status=status, conclusion=conclusion) for job in jobs["jobs"]]
        )
        jobs["total_count"] = len(jobs["jobs"])

    def test_newer_success_replaces_superseded_failure(self) -> None:
        self.add_new_run("completed", "success")
        self.evidence["workflow_runs"]["workflow_runs"][1]["conclusion"] = "cancelled"
        self.evidence["jobs"]["jobs"][0]["conclusion"] = "cancelled"
        self.assertTrue(reconcile(self.evidence, self.project)["mergeable"])

    def test_newer_pending_or_failed_run_blocks_old_success(self) -> None:
        self.add_new_run("in_progress", None)
        self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])
        self.evidence["workflow_runs"]["workflow_runs"][0].update(
            status="completed", conclusion="failure"
        )
        self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])

    def test_new_run_cannot_borrow_old_jobs(self) -> None:
        self.add_new_run("completed", "success")
        jobs = self.evidence["jobs"]
        jobs["jobs"] = [job for job in jobs["jobs"] if job["run_id"] == 1]
        jobs["total_count"] = len(jobs["jobs"])
        self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])

    def test_current_attempt_cannot_borrow_prior_attempt(self) -> None:
        self.evidence["workflow_runs"]["workflow_runs"][0]["run_attempt"] = 2
        self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])

    def test_missing_run_identity_fails_closed(self) -> None:
        del self.evidence["workflow_runs"]["workflow_runs"][0]["workflow_id"]
        self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])

    def test_duplicate_run_number_is_ambiguous(self) -> None:
        self.add_new_run("completed", "success")
        self.evidence["workflow_runs"]["workflow_runs"][0]["run_number"] = 1
        self.assertFalse(reconcile(self.evidence, self.project)["mergeable"])


class ControlSyncTests(unittest.TestCase):
    def setUp(self) -> None:
        self.config = {
            "control_number": 11,
            "github": {
                "expected_owner": "owner",
                "expected_repository": "project",
                "control_issue_title": "Control",
            },
            "branches": {"integration": "dev", "production": "main"},
            "worktrees": {"branch_prefix": "work"},
        }
        self.replacement = f"{control.CONTROL_START}\nnew state\n{control.CONTROL_END}"
        self.original = {
            "number": 11,
            "title": "Control",
            "state": "OPEN",
            "updatedAt": "original",
            "body": "Manual notes — preserve exactly.",
        }

    def test_legacy_marker_migrates_without_losing_notes(self) -> None:
        old = f"{control.LEGACY_START}\nold state\n{control.LEGACY_END}"
        body = f"Prefix\n{old}\nManual notes — unchanged.\n"
        expected = f"Prefix\n{self.replacement}\nManual notes — unchanged.\n"
        self.assertEqual(control.replace_control_block(body, self.replacement), expected)
        self.assertEqual(control.replace_control_block(expected, self.replacement), expected)

    def test_ambiguous_or_incomplete_markers_are_rejected(self) -> None:
        for body in (
            control.CONTROL_START,
            control.CONTROL_END + control.CONTROL_START,
            self.replacement + self.replacement,
            self.replacement + control.LEGACY_START + control.LEGACY_END,
        ):
            with self.subTest(body=body):
                with self.assertRaises(SystemExit):
                    control.replace_control_block(body, self.replacement)

    def test_missing_checks_are_not_green(self) -> None:
        self.assertEqual(control.check_summary([]), "not run")
        self.assertEqual(control.check_summary([{"status": "IN_PROGRESS"}]), "pending")
        self.assertEqual(
            control.check_summary([{"conclusion": "SUCCESS"}]),
            "observed success (not gate-verified)",
        )

    def test_work_pr_index_rejects_duplicates_and_foreign_repos(self) -> None:
        pr = {
            "headRefName": "work/185-migrate",
            "baseRefName": "dev",
            "isCrossRepository": False,
        }
        self.assertEqual(control.index_work_prs(self.config, [pr]), {185: pr})
        for prs in ([pr, pr], [{**pr, "isCrossRepository": True}]):
            with self.subTest(prs=prs):
                with self.assertRaises(SystemExit):
                    control.index_work_prs(self.config, prs)

    def test_failed_read_is_not_an_empty_inventory(self) -> None:
        with patch.object(control, "shell") as shell:
            shell.return_value.returncode = 1
            shell.return_value.stderr = "read denied"
            with self.assertRaises(SystemExit):
                control.output(["gh", "issue", "list"])

    def test_changed_issue_prevents_overwrite(self) -> None:
        changed = {**self.original, "body": "New manual notes"}
        with (
            patch.object(control, "open_issues_and_prs", return_value=([], {})),
            patch.object(control, "render_control_block", return_value=self.replacement),
            patch.object(control, "read_control_issue", side_effect=[self.original, changed]),
            patch.object(control, "write_with_body_file") as write,
        ):
            with self.assertRaises(SystemExit):
                control.sync_control(self.config)
            write.assert_not_called()

    def test_verified_write_preserves_body_and_is_idempotent(self) -> None:
        body = control.replace_control_block(self.original["body"], self.replacement)
        updated = {**self.original, "body": body, "updatedAt": "updated"}
        with (
            patch.object(control, "open_issues_and_prs", return_value=([], {})),
            patch.object(control, "render_control_block", return_value=self.replacement),
            patch.object(
                control, "read_control_issue",
                side_effect=[self.original, self.original, updated, updated],
            ),
            patch.object(control, "write_with_body_file") as write,
        ):
            control.sync_control(self.config)
            control.sync_control(self.config)
            write.assert_called_once()
            self.assertEqual(write.call_args.args[1], body)


class ClosureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.config = {
            "control_number": 11,
            "github": {"expected_owner": "owner", "expected_repository": "project"},
            "branches": {"integration": "dev", "production": "main"},
            "worktrees": {"branch_prefix": "work"},
        }
        self.event = {
            "repository": {"full_name": "owner/project"},
            "pull_request": {
                "number": 191,
                "merged": True,
                "head": {"ref": "work/185-migrate", "sha": "a" * 40,
                         "repo": {"full_name": "owner/project"}},
                "base": {"ref": "dev"},
            },
        }
        self.pr = {
            "number": 191, "state": "MERGED",
            "headRefName": "work/185-migrate", "headRefOid": "a" * 40,
            "baseRefName": "dev", "isCrossRepository": False, "body": "Refs #185",
        }

    def test_issue_must_match_branch_and_reference(self) -> None:
        self.assertEqual(closure.issue_from_pr(self.pr, self.config), 185)
        for body in ("Refs #11", "Refs #186", "Refs #185 and Refs #186", ""):
            with self.subTest(body=body):
                self.assertIsNone(closure.issue_from_pr({**self.pr, "body": body}, self.config))

    def test_only_integration_branch_can_reference_release_issue(self) -> None:
        release = {**self.pr, "baseRefName": "main", "body": "Refs #187"}
        self.assertIsNone(closure.issue_from_pr(release, self.config))
        self.assertEqual(closure.issue_from_pr({**release, "headRefName": "dev"}, self.config), 187)

    def test_live_closure_matches_event_identity(self) -> None:
        with patch.object(closure, "gh", return_value=json.dumps(self.pr)):
            self.assertEqual(closure.current_closed_pr(self.event, self.config), self.pr)

    def test_stale_closure_cannot_change_issue(self) -> None:
        for change in ({"state": "OPEN"}, {"headRefOid": "b" * 40}, {"isCrossRepository": True}):
            with self.subTest(change=change):
                with patch.object(closure, "gh", return_value=json.dumps({**self.pr, **change})):
                    self.assertIsNone(closure.current_closed_pr(self.event, self.config))

    def test_foreign_closure_does_not_read_or_write(self) -> None:
        self.event["pull_request"]["head"]["repo"]["full_name"] = "other/project"
        with patch.object(closure, "gh") as query:
            self.assertIsNone(closure.current_closed_pr(self.event, self.config))
            query.assert_not_called()


class SetupTests(unittest.TestCase):
    def setUp(self) -> None:
        self.policy = {"required_checks": ["PR metadata"], "required_approving_reviews": 1}
        self.rule = {
            "required_status_checks": {"strict": True, "contexts": ["PR metadata"], "checks": []},
            "required_pull_request_reviews": {"required_approving_review_count": 2},
            "enforce_admins": {"enabled": True},
            "allow_force_pushes": {"enabled": False},
            "allow_deletions": {"enabled": False},
            "required_conversation_resolution": {"enabled": True},
        }

    def test_existing_stronger_review_requirement_is_accepted(self) -> None:
        self.assertEqual(setup.protection_failures(self.rule, self.policy), [])

    def test_missing_or_weaker_protection_is_rejected(self) -> None:
        for key, value in (
            ("required_status_checks", {"strict": True, "contexts": []}),
            ("required_status_checks", {"strict": False, "contexts": ["PR metadata"]}),
            ("required_pull_request_reviews", {"required_approving_review_count": 0}),
            ("enforce_admins", {"enabled": False}),
            ("allow_force_pushes", {"enabled": True}),
            ("allow_deletions", {"enabled": True}),
            ("required_conversation_resolution", {"enabled": False}),
        ):
            with self.subTest(key=key, value=value):
                self.assertTrue(setup.protection_failures({**self.rule, key: value}, self.policy))

    def test_setup_only_reads_repository_bound_protection(self) -> None:
        config = {
            "github": {
                "expected_owner": "owner",
                "expected_repository": "project",
                "branch_protection": {"integration": self.policy, "production": self.policy},
            },
            "branches": {"integration": "dev", "production": "main"},
        }
        with (
            patch.object(setup, "read_control_issue") as issue,
            patch.object(setup, "output", return_value=json.dumps(self.rule)) as query,
        ):
            self.assertEqual(setup.verify(config), "owner/project")
            issue.assert_called_once_with(config)
            self.assertEqual(
                [call.args[0] for call in query.call_args_list],
                [
                    ["gh", "api", "repos/owner/project/branches/dev/protection"],
                    ["gh", "api", "repos/owner/project/branches/main/protection"],
                ],
            )

    def test_setup_stops_when_protection_cannot_be_verified(self) -> None:
        config = {
            "github": {"expected_owner": "owner", "expected_repository": "project"},
            "branches": {"integration": "dev", "production": "main"},
        }
        with (
            patch.object(setup, "read_control_issue", side_effect=SystemExit(2)),
            patch.object(setup, "output") as query,
        ):
            with self.assertRaises(SystemExit):
                setup.verify(config)
            query.assert_not_called()


class RetiredRuntimeTests(unittest.TestCase):
    def test_retired_runtime_paths_are_rejected(self) -> None:
        paths = [
            ".claude/hooks/run",
            ".github/claude/prompts/review.md",
            ".claude-workflow.json",
            "workflow/claude_flow.py",
            "workflow/local_metrics.py",
            "scripts/claude-exec",
            "workflow/release_manifest.py",
            ".chatfreept/project.json",
            "src/common/prompts.ts",
        ]
        self.assertEqual(self_test.retired_runtime_paths(paths), sorted(paths[:6]))

    def test_agent_action_cannot_be_reintroduced(self) -> None:
        for invocation in (
            "      - uses: anthropics/claude-code-action@v1",
            "        uses: 'anthropics/claude-code-action@sha'",
        ):
            with self.subTest(invocation=invocation):
                self.assertTrue(
                    any(
                        pattern.search(invocation) and "ChatGPT-only" in message
                        for pattern, message in RULES
                    )
                )


if __name__ == "__main__":
    unittest.main()
