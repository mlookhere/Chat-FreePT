"""Regression checks for the migrated CI and live metadata contracts."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import validate_pr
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


if __name__ == "__main__":
    unittest.main()
