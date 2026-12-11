# ChatGPT-only CI migration — #185

Pinned source: mlookhere/CI-Pipline@08b19629516dd5da9e781e0e8cfb69d1f2ae44b0. Target baseline: mlookhere/Chat-FreePT@501afdca54066be37cf009c72a47564fa2ab4830.

## First slice: configuration contract

- Adapt the upstream four-file .chatfreept contract to Chat-FreePT, control #11, dev/main, and the six existing release milestones. Source version 0.6.2 is not a verified browser bundle version.
- Preserve every existing command group, stage, quality threshold, branch check name, and dependency audit setting. Keep TypeScript/npm build, packaging and coverage rather than adopting upstream Python project commands.
- Retain legacy risk paths during migration; add .chatfreept to CI risk. The old runtime remains present and the migration flags explicitly say so. No old configuration or workflows have been removed in this slice.
- Adapt the upstream contract validator to the actual six milestones. It is not wired into the required workflow self-test yet; the next slice must switch readers and run it as a required gate.

## Tree comparison (first level)

The upstream and target share ci/run, requirements-ci.txt, mypy-advisory.ini, workflow/clean_install.py, local_metrics.py, pin_actions.py, and the nightly workflow by blob identity. Target ci/run.py and quality.py, bootstrap and GitHub setup, PR/release/security/control workflows, and workflow modules differ. The upstream supplies eight chatfreept_* modules and release_plan.py. Target retains Claude-only workflow/lease/review modules and extension-specific build, package, verify-package and icon scripts. These extension scripts must remain unchanged.

Recursive inventory of nested directories remains to be completed in smaller batches because the repository tool limits calls per batch. Do not replace the tree wholesale. Next switch configuration readers, port control/check evaluation and tests, migrate workflows with existing job names, then remove obsolete runtime and update documentation. Keep manual consent, exact-head checks and all quality gates.

## Second slice: active configuration readers

The stage runner and quality gate now read .chatfreept/ci.json. PR metadata and workflow policy read .chatfreept/github.json; size limits remain in the CI config. The existing self-test additionally invokes the project contract validator, retaining legacy checks until their replacement is verified. Stage execution rejects missing, empty or invalid command groups, including bootstrap, instead of reporting success with zero commands. No command group or quality limit was removed. The first PR run passed 411 extension tests, build/package, audit, fast and policy; metadata failed because the PR lacked risk:ci. The existing label was applied before this commit.

## Third slice: fresh metadata and required regression coverage

The live metadata validator uses the configured repository explicitly and verifies the PR number, head SHA, head/base branch names and open state before accepting its current body and changed paths. Event author identity remains trusted. Six standard-library regressions exercise stale metadata, mismatched revisions, foreign repositories, invalid stage groups and command ordering. The mandatory fast self-test rejects zero executed regressions. Exact head 097c67d passed all six regressions, 411 extension tests and all five required gates (PR CI 48753278448, security 48753278400). Both PR and release workflows now explicitly trigger on opened, synchronize, reopened, edited, labeled, unlabeled, ready_for_review and converted_to_draft. Existing merge queue trigger, required job names, permissions and gate commands are unchanged. Exact-head and actual metadata-edit event verification remain required. Regular GitHub MCP is temporarily authorized by the repository owner; keep the explicit repository lock and verify writes.

## Runtime retirement and extension provisioning

Verified 649a3ee: all five required gates passed (48758419437 and 48758419340). Recursive tracked tree was complete (193 entries). This change removes retired Claude hooks, agent definitions, launchers, lease/report modules and review-only assets, and switches mandatory self-test from retired hook validation to a denylist of retired tracked runtime paths. Existing deterministic compilation, executable, PR template, label, stage, portability, UTF-8, artifact and workflow security checks remain. Existing legacy environment fallbacks and local secret ignore rules remain for compatibility, not execution. The extension now provisions the ChatGPT-only template and adapts actual repository identities and Issue IDs. The release manifest, dependency audit, extension packaging, typed advisory tool and deterministic drift reporter remain. No live protection changes. Migration stays pending until exact-head CI and integration are verified.
