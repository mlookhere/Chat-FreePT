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
