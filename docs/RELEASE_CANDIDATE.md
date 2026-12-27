# Source-built release candidate

Refs #186. This is a candidate, not a production release.

## Baseline and version

Integration baseline: `7d16862aa829e4b2c1d82a67ab177e4f5b36e054`.
Production rollback reference: `main@2c05b83aa6dc4854ba81b146e4a1075364a209d6` (0.3.0).
The current candidate is 0.10.11. Repository discovery reads the newest mounted
assistant protocol code block in the selected conversation, including standard
pre/code layouts. An unbound project form is prefilled without sending, changing
an existing repository selection or treating the hint as a completed checkpoint.
Version 0.10.10 applied exact pinned formatter corrections and
npm-resolved development dependency updates (parse5 8.1.1, entities 9.0.0,
semver 7.8.6). Version 0.10.9 used behavior-preserving Resume helper extraction
for the existing complexity gate. Version 0.10.8 addressed the owner-reported rollover seed text staged
but rejected as a draft, and Resume failing to attach after a manual native send.
Rollover uses the same full-token whitespace comparison throughout staging,
submission and receipt-based adoption; explicit Resume attaches to a native
reply rather than resending. Confirmed pre-send rollover failures retry the
same seed; uncertain Send delivery is not replayed.
Version 0.10.7 was a packaging-only revision of 0.10.6. The owner
confirmed initial automatic submission and at least three consecutive autonomous
continuations passed on 0.10.6 (see #186). No conversation runtime changes are
included in 0.10.7. Before that repair, initial project start failed at insertion
verification.
Initial planning now uses the same full-token comparison as continuation, with
exact preservation of whitespace-sensitive briefs. Incomplete insertion diagnostics
include expected/actual lengths and a whitespace comparison without raw text.
Version 0.10.5 refactored Send retry for CI complexity compliance.
Version 0.10.4 restored explicit missing-marker recovery and
native whitespace-compatible continuation prompts. The manual Send trace shows
a successful generation request; the Resume trace shows a synthetic streaming
state and reprocessing of an already-completed unmarked reply without a send.
The archived 0.8.6 runtime had explicit missing-marker recovery and a permissive
98% character-count check. Restore the recovery behavior, but compare the full
text with whitespace reflow allowed for generated protocol instructions, while
keeping formatted user briefs and queued messages protected.
Version 0.10.3 addressed recorder mutation feedback and native Send discovery/ownership. Version 0.10.2 restored native Send activation.
The Spaces capture showed a native Send control appearing after Resume, with
no recorded Send click or identifiable generation request. The sanitized capture
does not establish the exact live submission blocker. Recorder status updates
are coalesced, extension-owned DOM changes excluded, and streaming/unknown-size
fetch bodies are not cloned by the optional diagnostics bridge. Version 0.10.1 addressed multiline insertion and checkpoint
retry; 0.10.0 introduced established-conversation attachment. Earlier 0.9.x
changes introduced native Send initiation, the editable project brief and version
enforcement. This does not assert parity with older compiled builds or production
acceptance.

Every change to an installable candidate advances the version: patch for small
changes and fixes (0.9.2), minor for larger feature changes (0.10.0), major for
completed milestone releases (1.0.0). Keep package, lockfile, manifest and both
Chat FreePT source-version declarations synchronized. Protocol version 1 is separate.
Packaging enforces all source declarations against the built manifest and, in PR
and release CI, requires the version to increase over the target branch.
No new extension permissions are requested.

## Archive evidence

The committed v0.8.6 ZIP was independently checked: SHA-256
`0da7a6fe9a0359fec06c42cf06b11e252b44d28785f37bfa0c906ae5987de01a`,
10 files, ZIP CRC verification passed, Manifest V3 version 0.8.6. This matches its
archive README; the README explicitly disclaims maintained-source provenance.
The archive declares storage, notifications, alarms, scripting and explicit ChatGPT
host permissions; the maintained source declares only storage and notifications,
with ChatGPT content-script matches. Do not copy additional permissions blindly.
No v0.8.7 archive was present in the dev release directory. Behavioral parity
and authenticated Chrome acceptance remain unverified.

## Candidate release notes

Integrated changes: native composer/draft isolation, durable initial-plan recovery,
conversation-scoped checkpoints and rollover, dependency reconciliation, and
ChatGPT-only CI configuration. Explicit external authorization remains manual.
Historical fixtures and green integration checks do not establish live parity.

## Build and install

Use the PR CI artifact named `chat-freept-pr-<number>` from a successful run of
the exact candidate head. Download and extract the artifact wrapper, then extract
the inner chat-freept.zip into a dedicated directory. On Windows verify the inner
ZIP with `Get-FileHash .\chat-freept.zip -Algorithm SHA256`; record the result,
PR head, workflow run and artifact ID together in #186. For local source builds,
use `npm ci`, `npm run build`, then `npm run package` from the checked-out source.
The package verifier checks the expected ten files and manifest version.
Packaging requires a Git checkout and Python 3.10+ (CI_PYTHON, PYTHON_BIN, or
python on PATH). The standard-library ZIP writer uses sorted stored entries,
fixed timestamps and file modes, checks repeat output with reversed input order,
and verifies the archive CRC. Identical dist bytes produce identical ZIP bytes;
this does not guarantee identical compiler output across toolchain versions.
The inner ZIP SHA-256, actual checkout commit, version, size and file list are
recorded in artifacts/ci/package.json (the existing CI report artifact).

Pause automation and preserve existing drafts/queue before updating. Prefer a
separate Chrome profile for acceptance; never run two enabled copies on the same
conversation. Open chrome://extensions, enable Developer mode and Load unpacked
from the extracted directory. For rollback disable the candidate and re-enable
the previously working extension, retaining its original directory and profile.
Do not remove the original extension or clear its storage during testing.

## Live acceptance matrix

Owner-reported v0.10.6 results: initial automatic submission and three consecutive
autonomous continuations passed. Retest the packaging-only candidate and record
Chrome version, artifact checksum, pass/fail, and redacted evidence in #186.
Other scenarios remain pending.

| Scenario | Expected result |
| --- | --- |
| Native composer and attachments | Text, attachments and native send remain intact; no duplicate submissions. |
| Repository and Project binding | Conversation stays bound to its original repository and Project. |
| Queue and draft preservation | FIFO order survives refresh; manual drafts are not overwritten. |
| Pause, stop and resume | Pending automatic sends stop; explicit resume reconciles the current turn. |
| Active MCP operations | No automatic continuation while active tool work is known; independent CI may continue. |
| Maximum-length rollover | New conversation adopts the correct checkpoint and queue exactly once. |
| Independent and duplicate tabs | No cross-conversation state bleed or competing sends. |
| Diagnostics | Export records lifecycle and failures without credentials or raw private text. |
| Manual consent | External consent and OAuth remain user-controlled; no automatic approval. |

## Promotion gate

Require all five implementation checks on the exact PR head, actual browser
acceptance, version decision, package checksum/source mapping, and resolution
of archive parity before #187. Do not interpret missing checks as success.
