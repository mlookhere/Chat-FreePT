"""Regression checks for the migrated CI and live metadata contracts."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import validate_pr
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


if __name__ == "__main__":
    unittest.main()
