# T3 Code (Marc) fork tooling

`fluidsonic/main` = upstream `main` + every `fork/<order>-<name>` branch on this fork, rebuilt by `fork-sync.ts`.

- `fork/10-pr-20145` tracks upstream PR #20145 and is dropped once it's merged or closed.
- `fork/10.1-<name>` is stacked on `fork/10-*`; `fork/20-<name>` is based on upstream `main`.
- `fork/01-upstream-fixes` carries fixes for upstream `main` breaking our checks; it drops itself once upstream has them.
- Add a topic by pushing a branch with that name; remove it by deleting the branch.
- Related topics share one branch, one commit per change, so they stop conflicting with each other on
  every sync. Add a change to the branch it belongs to before you start a new one.
- Any other `fork/` name stops `review` and the sync until it is renamed. Park unfinished work as `hold/<name>`.

```sh
node fork-sync.ts --notes notes.md  # sync, check, push, build, and release on fluidsonic/t3code
node fork-sync.ts --dry-run         # sync and check only
node fork-sync.ts install           # install the newest local build now, quitting and reopening the app
node fork-sync.ts apk               # build the APK from the checkout and attach it to the latest release
node fork-sync.ts review            # pin upstream main and tracked PR heads; print the new code and fork changes since the last release
node fork-sync.ts --reviewed --notes notes.md  # sync onto exactly what review pinned
```

The daily task scans the new code `review` prints for security and privacy problems before it syncs
with `--reviewed`. Nothing it hasn't read gets installed, run by git hooks or tests, pushed, or built,
even when upstream moves during an hour-long sync. A severe finding stops the sync and asks Marc.
`review <upstream commit>` pins an older commit, such as the one before a severe change. A pin serves
one sync.

Each sync builds a newer `<version>-marc.<UTC minute>` and creates a `fluidsonic/t3code` GitHub release
with its zip, a dmg, and `latest-mac.yml`. Its notes are the `--notes` file: a short bullet list of
what's noteworthy since the previous release, which the daily task writes from what it reviewed. The
app on any Mac checks the latest release every few minutes and offers to restart into it, like the
official app does. When the app isn't running here, the sync installs the build directly. `feed/`
keeps the last two builds locally.

To install on another Mac, open the dmg from the latest release and drag the app to Applications. The
app isn't notarized, so the first launch needs Open Anyway in System Settings > Privacy & Security.

Each release also carries an arm64 APK of the mobile app as `io.fluidsonic.t3marc`, so it installs next
to the official app. Install the first one from the release by hand; after that, Settings > About >
Check for updates downloads the latest release's APK and hands it to Android's installer. Upstream's
over-the-air updates are off, push notifications don't arrive (T3's Firebase project only knows the
official app), and T3 Connect sign-in may not work. A failed Android build doesn't stop the Mac release;
fix it, then run `apk` from `fluidsonic/main`. Android installs an update only when it's signed like the
installed app, so keep `android-signing.p12`, which the first build creates, and copy it along with
`signing.keychain-db`.

macOS only accepts an update signed like the running app, so every build is signed with one
self-signed identity in `signing.keychain-db`, which the first sync creates. Don't delete it, and
copy it to any other Mac that runs the sync: a build signed with another identity doesn't install as
an update anywhere, and each Mac then needs one install by hand. On macOS before 27, `codesign` finds the identity only
when that keychain is on the user search list, so after copying it run `security list-keychains -d user -s
~/Library/Keychains/login.keychain-db ~/Documents/t3-code-fork-meta/signing.keychain-db` once.

Builds from before the GitHub feed read their updates from `127.0.0.1:47825`; `serve` (run by
`com.fluidsonic.t3marc.updates.plist`) keeps that working until the app has updated once. Then unload it:

```sh
launchctl bootout gui/$(id -u)/com.fluidsonic.t3marc.updates
rm ~/Library/LaunchAgents/com.fluidsonic.t3marc.updates.plist
```

The daily task resolves rebase conflicts itself in `~/Documents/t3-code-fork` and pushes the resolved
topic; `rerere` replays recorded resolutions. `known-test-failures.txt` lists tests that also fail on
upstream `main` on this Mac.

A conflict between two topics while `fluidsonic/main` is assembled can't be fixed by rebasing a
PR-tracking topic, since the sync merges the PR's head as is. Resolve it once in a scratch worktree
of `~/Documents/t3-code-fork` at the integration state just before that merge, commit with
`core.hooksPath=/dev/null` so rerere records it, remove the worktree, and rerun.

## Watching

Act on an item once its condition holds, then remove it here.

- Next release after 29 Dec 2026: 19 branches became 8 without a change in what they build, so
  `review` lists all their commits as "(new)" and the old names as "deleted". The one new change is
  "Pinned collapses under its own heading, sections animate, rows are tighter"
  (fork/71-thread-list). Leave the rest out of the notes. Merged:
  fork/13-codex-fixes (13, 17), fork/20-web-tweaks (20, 24, 50), fork/22-browser (22, 23, 73),
  fork/26-thread-groups (26, 27), fork/40-claude (40, 60), fork/61-agent-thread-tools (12, 61, 62),
  fork/68-turns-resume (68, 70), fork/71-thread-list (65, 71).
  The first sync can hit conflicts rerere hasn't seen in this form. In the translation catalogs and
  `docs/user/thread-sidebar.md`, keep both sides. In `agentContextBudget.json`, add up what each
  branch adds to upstream's value.

- fork/67-pr-59419 × fork/61-agent-thread-tools: the merge conflicts in
  `apps/server/src/mcp/OrchestratorMcpService.ts` (task status result). Keep both: fork/61's
  `const heldRuns = heldQueuedRunCount(childControls.runs);` and the PR's `const startHold = …`.
  rerere has it recorded; if either side moves those lines, resolve it the same way.
- pingdotgg/t3code#63524 (host updates wait for running threads; replaces the closed #56746): if it
  merges, it treats threads waiting on an approval as blocking the restart and says a restart cancels
  their question, which is wrong with fork/68-turns-resume, where those threads resume and ask
  for the approval again. Count them as resumable again in fork/68.
