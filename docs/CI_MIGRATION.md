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

## Complete recursive comparison

Compared all 122 target and 79 upstream tracked blobs at ced88f2 and pinned upstream 08b1962, with non-truncated Git trees. Within the CI/configuration/docs scope, 14 files are byte-identical, 27 are adapted, 8 are target-specific and 13 are upstream-only.

| Category | Intentional differences |
| --- | --- |
| Shared, unchanged | Issue/PR templates, nightly workflow, CI interpreter entrypoint, requirements and advisory configuration, drift/validation wrappers, clean install, action pinning and typed advisory. |
| Adapted configuration | Four .chatfreept files use actual repository identity, six milestone Issues, extension source version and TypeScript-specific commands. Dependabot retains npm and CI dependency updates. |
| Adapted execution and security | PR/release/security/control workflows, bootstrap, resolver, CI runner/quality, pre-commit and workflow policy preserve target job names and deterministic gates. Metadata reads are repository-bound and fresh; setup checks existing protection without replacing it. |
| Adapted control/evidence | Contract, checks, control synchronization, PR closure, dependency audit, release manifest, drift reporting and self-test retain target semantics and fail closed. |
| Target-specific | CI migration record, deterministic flow dispatcher, four extension build/icon/package/verification scripts, existing-repository setup verifier and mandatory CI regression suite. |
| Upstream-only | Seven CHATFREEPT documentation guides and chatfreept_diagnostics.py, chatfreept_extension_protocol.py, chatfreept_runtime_audit.py, chatfreept_stages.py, chatfreept_state.py, local_metrics.py and release_plan.py. Do not blindly vendor: target already owns runtime diagnostics, TypeScript protocol/state, stage execution, runtime absence validation and milestone/release tracking. Local legacy metrics were retired. Full behavioral parity of these upstream-only utilities is not claimed. |

The retirement head ced88f2 passed 36 CI regressions and 411 extension tests, with build/package, fast, audit and workflow policy green. Metadata alone rejected missing risk:security and risk:large-change labels on the PR and Issue; both existing labels were applied and verified. Large deletion scope is intentional to avoid a partially migrated runtime. Live branch-protection reads returned HTTP 403 (Resource not accessible by integration) for both dev and main. No settings were modified. The offline strict verifier must not claim merge authorization on incomplete evidence; normal GitHub protection enforcement remains required. Protected-default-branch control synchronization and actual Chrome validation still need live evidence. No production changes.
