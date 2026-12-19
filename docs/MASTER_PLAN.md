# Chat FreePT — master release plan

## Goal and current baseline

Finish the native ChatGPT composer and conversation-recovery candidate from maintained TypeScript source, reconcile the current Chat FreePT CI-Pipline template, validate in Chrome, and promote only a verified release. Do not start a new repository or reset history.

- Repository: `mlookhere/Chat-FreePT`; control: #11.
- Production: `main@2c05b83aa6dc4854ba81b146e4a1075364a209d6` (v0.3.0).
- Integration: `dev@717a8df79a0c60b8b2ff5d65ada3eb429326c174` (package v0.6.2).
- Existing work: #165 / PR #184 / `work/165-source-parity`; baseline head `43cbd2dceb4890b5b618dd4924160d1e0695cbcb`. Run 48498720604: 279/279 tests and build/package passed, metadata/audit/workflow policy passed, fast gate failed on four Prettier files. This is a test candidate, not a green release.
- Existing related PRs #177, #179, #181, #183 are merged. Reconcile their open issue records against actual integrated content and check evidence; no duplicate implementation PRs. #183 was merged with red metadata, so do not cite it as a green release gate.
- Existing CI is installed, adapted to TypeScript, and has explicit dev/main configuration. The upstream template now has .chatfreept/{ci,extension,github,project}.json and Chat FreePT workflow modules; the project still has .claude and legacy Claude workflow tooling. Do not reseed or copy legacy template instructions over the existing project.
- Use the authorized Direct GitHub MCP connection with the documented official GitHub fallback for missing Actions/labels capabilities. Keep all user-owned consent and authorization manual.

## Required gates

Every implementation PR must pass PR metadata, Fast deterministic gates, PR test/build gates, Dependency audit, and Workflow policy on its exact head; conditional skips are not substitutes for required successes. Fast includes workflow self-test, quality, formatting, lint, typecheck. PR includes unit, coverage, build and package. Production requires Release metadata, Full regression and production build, and Workflow policy, plus any other applicable required checks. Never lower thresholds, omit tests, or merge with missing/pending/red checks.

## 1. Establish a green source-built native integration baseline — #165

Priority clarification (2026-12-10): the autonomous turn lifecycle is the foundation. Distinguish native generation, MCP execution and independently running GitHub Actions. Known active work must block automatic submission; CI may continue independently across turns. Reuse the current controller, durable checkpoints and existing branch. Keep all deterministic merge and release gates unchanged. Add regression coverage for network/DOM disagreement, tool activity, duplicate completion and delayed recovery before expanding scope.

State: in progress; PR #184, existing branch. Reuse already integrated safe staged composer (#176/#177), pane isolation (#178/#179) and companion surface (#180/#181).

Acceptance:
- Reproduce exact pinned Prettier output for panel.ts, checkpoint-recovery.test.ts, continuation-panel.test.ts and panel.test.ts; run formatter rather than further speculative whitespace edits. If the environment cannot obtain the pinned formatter, use a narrowly scoped diagnostic on a separately tracked CI change; never bypass the check.
- Preserve 279-test baseline plus regression coverage for native drafts/attachments, same-conversation isolation, terminal status recognition, completed checkpoints, pause/stop and explicit resume. A pasted status marker is not a new project brief; prevent an unintended restart of planning for a bound conversation.
- Inventory outstanding v0.8.6 source features; finish scoped source parity with evidence rather than relying on compiled ZIP alone. Preserve state, queue, attachments and draft text; persist before consuming user content and fail safely on ambiguous state.
- All five required checks green; verify source-built installable ZIP, document actual limitations and merge to dev only after green. Keep browser acceptance outstanding until observed.

Areas: src/content/, src/common/, tests/, docs/MASTER_PLAN.md. Labels: type:feature, state:active; assess risk paths against actual diff. Gates: full PR suite above.

## 2. Durable handoff and recovery — #166

State: existing issue and branch; resume from current dev after item 1, never overwrite another conversation's state. Review prior archived build and diagnostics, isolate pending rollover to the bound Project/repo, validate adoption, interrupted turns, delayed composer hydration, multi-tab ownership and explicit stop. Scope consent detection to notifying the user and resuming after genuine user action; no automated approval of consent cards or OAuth.

Acceptance: preserve queue/checkpoint/repo on rollover, reject stale/foreign transcripts, no duplicate sends or unsafe automatic confirmation; verify archive provenance/checksum and maintain regression fixtures, full PR gates and package. Areas: navigation, storage, controller, transcript, page signals, tests, releases. Labels: type:bug, state:ready, risk:security if matching paths.

## 3. Reconcile dependency audit and existing merged work — #182

State: PR #183 already merged; do not create duplicate implementation PR. Inspect integrated lockfile and real audit results, verify #176/#178/#180 implementation evidence on dev, reconcile stale issue records and control table. If #182 requires additional code, record a new independently scoped issue rather than a second PR for the same completed work.

Acceptance: clean install, unchanged audit and full PR gates on integration candidate, no unresolved high/critical advisories under configured policy, documented prior metadata failure and actual current check evidence. Areas: package.json, package-lock.json, ci requirements if needed, issue records. Labels: type:maintenance, state:active, risk:dependencies.

## 4. ChatGPT-only CI control plane migration — #185

State: ready after item 1; one work branch from current dev, one PR. Compare actual upstream tree to project; inventory recursive file counts and paths, restore only required files and document intentional differences. Preserve project build/package scripts and existing history. Migrate from legacy Claude configuration to current .chatfreept contract, preserving required job names, repo lock, CI entrypoints and all quality gates; remove unused Claude runtime/advisory integration only after replacements are verified. Correct stale PR metadata snapshot and control-sync behavior without weakening gates. Verify missing labels and create only those actually required.

Acceptance: ChatGPT-only deterministic CI, full PR and workflow-policy checks, template/source mapping, self-tests for metadata edits/required checks and control state, bootstrap and fast/pr/release entrypoints intact. Areas: .chatfreept/, .claude/ migration, ci/, workflow/, scripts/, .github/, docs/. Labels: type:maintenance, state:ready, risk:ci; add other matching risk labels when needed.

## 5. Release candidate and browser validation — #186

State: ready after items 1–4. Build from verified integrated source. Compare with archived v0.8.6/v0.8.7 behavior; choose and document consistent package/manifest version without mislabeling the existing 0.6.2 candidate. Record ZIP SHA-256, source head, installation/upgrade/rollback instructions, and release notes. No new permissions unless explicitly required and reviewed.

Acceptance: full PR gates, package verification, actual Chromium smoke where available, live Chrome checks of composer, native attachments, project lock, queue, pause/resume, rollover, tabs, diagnostics and manual consent. Record exact observed results; request human validation only for tests requiring the user's live environment. Areas: manifest/package metadata, tests, packaging, README/docs, releases. Labels: type:maintenance, state:ready, risk:dependencies, risk:security if matching paths.

## 6. Production promotion — #187

State: blocked by all prior acceptance criteria. Existing release-control exception: release Issue and dev-to-main PR, no direct main pushes or separate feature branch for promotion.

Acceptance: exact integrated source head and all production gates green, live browser acceptance recorded, artifact and checksum tied to release source, release notes and rollback reference, post-merge verify main/dev content and update #11. Areas: release metadata, production PR, artifacts, tags/releases as appropriate. Labels: type:release, state:ready; apply applicable risk labels.

## Operating notes

One independently deliverable implementation = one Issue, one work branch from dev, one PR into dev. Historical already-merged slices are not reopened for duplicate code. Record decisions and evidence in the control Issue, not chat memory. Never treat a test artifact as a production release. Do not automatically submit third-party consent. If the same causal failure persists after three attempts, report the concrete blocker instead of repeating guesses.


## Item 5 acceptance clarification — 2026-12-12

Continue #186 / PR #192. The user requires activation in established ChatGPT conversations, not only empty chats. Detect existing discussion, preserve same-repository checkpoints and use a resume-specific initial prompt instead of a new master plan. Do not send while known native generation or tools are busy; reject conflicting repo checkpoints. Include tests for native Send, existing-conversation initiation, saved retry, and repo mismatch. Package v0.10.0 after full gates; live retest remains mandatory. Repository dropdown discovery via the authenticated MCP session is an outstanding improvement: investigate a supported, user-authorized approach with manual repository entry fallback; no credential scraping or consent bypass. Keep release #187 blocked until acceptance. Every candidate change increments patch/minor/major as appropriate, with synchronized metadata and no CI exceptions.
