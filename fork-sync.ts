#!/usr/bin/env node
// Rebuilds `fluidsonic/main` from upstream main plus every `fork/<order>-<name>` branch on origin,
// then builds "T3 Code (Marc).app" and releases it on the fork as a zip with its blockmap, a dmg and
// latest-mac.yml, plus an Android APK, with the notes it's given. Installed apps on any Mac update
// from the latest release; the Android app offers it in Settings > About.
//
//   node fork-sync.ts --notes <file>
//                                  sync, check, push, build, release with these notes: a short
//                                  bullet list of what's noteworthy since the last release
//   node fork-sync.ts --dry-run    sync and check only; push and build nothing
//   node fork-sync.ts review [<upstream commit>]
//                                  pin upstream main (or that commit) and tracked PR heads, and print
//                                  what they add since the last release, to scan before anything runs it,
//                                  then the fork changes since then, for the notes
//   node fork-sync.ts --reviewed --notes <file>
//                                  sync onto exactly what `review` pinned, not the latest upstream
//   node fork-sync.ts install      install the newest local build now, quitting and reopening the app
//   node fork-sync.ts apk          build the APK from the checkout and attach it to the latest release
//   node fork-sync.ts serve        serve feed/ on 127.0.0.1 for builds from before the GitHub feed
//
// Branch scheme (the branch list is the source of truth):
//   fork/10-pr-20145       tracks upstream PR #20145; dropped once the PR is merged or closed
//   fork/10.1-<name>       stacked on fork/10-*; rebased onto it on every sync
//   fork/20-<name>         based on upstream main
// Orders sort numerically per segment. A topic whose commits all landed upstream is deleted.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

const REPO = process.env.T3_FORK_REPO ?? join(process.env.HOME ?? "", "Documents/t3-code-fork");
const UPSTREAM_REPO = "pingdotgg/t3code";
const FORK_REPO = "fluidsonic/t3code";
const INTEGRATION = "fluidsonic/main";
const MAIN_CHECKOUT = join(process.env.HOME ?? "", "Documents/t3-code");
// Local `main` in MAIN_CHECKOUT carries this commit on top of upstream; it never belongs in a topic.
const NOTES_SUBJECT = "fork: agent notes";
const APP_ID = "com.fluidsonic.t3marc";
const PRODUCT_NAME = "T3 Code (Marc)";
const OFFICIAL_APP_ID = "com.t3tools.t3code";
const INSTALL_PATH = `/Applications/${PRODUCT_NAME}.app`;
const LEGACY_INSTALL_PATHS = ["/Applications/T3 Marc.app"];
const META = new URL(".", import.meta.url).pathname;
const FEED_DIR = join(META, "feed");
const FEED_PORT = 47825;
const FEED_URL = `https://github.com/${FORK_REPO}/releases/latest/download`;
// The app's updater (Squirrel.Mac) accepts only builds matching the running app's designated
// requirement; ad-hoc signatures never match, so every build is signed with one local identity.
const SIGNING_KEYCHAIN = join(META, "signing.keychain-db");
const SIGNING_NAME = "T3 Code Marc Local Signing";
// Android installs an update only when it's signed with the same key as the installed app.
const ANDROID_PACKAGE = "io.fluidsonic.t3marc";
const ANDROID_KEYSTORE = join(META, "android-signing.p12");
const ANDROID_KEY_ALIAS = "t3marc";
const ANDROID_KEY_PASSWORD = "t3marc";

// What `review` pinned: `upstream` and `pr-<number>`.
const REVIEW_REFS = "refs/fork-review";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const reviewed = args.includes("--reviewed");
const report: string[] = [];
let pushed = false;
// Homebrew installs rustup keg-only; the desktop build needs cargo. T3 Code sets ELECTRON_RUN_AS_NODE
// for agents, which would leak into the build's Electron probes.
const { ELECTRON_RUN_AS_NODE: _electronRunAsNode, ...inheritedEnv } = process.env;
const env = { ...inheritedEnv, PATH: `${join(REPO, "node_modules/.bin")}:/opt/homebrew/opt/rustup/bin:${process.env.PATH}` };

class SyncError extends Error {}
const fail = (message: string): never => {
  throw new SyncError(message);
};

function exec(cmd: string, argv: string[], options: SpawnSyncOptions = {}) {
  const result = spawnSync(cmd, argv, { cwd: REPO, encoding: "utf8", env, ...options });
  return {
    ok: result.status === 0,
    out: `${result.stdout ?? ""}`.trim(),
    err: `${result.stderr ?? ""}`.trim(),
  };
}
function git(...argv: string[]): string {
  const result = exec("git", argv);
  if (!result.ok) fail(`git ${argv.join(" ")}\n${result.err || result.out}`);
  return result.out;
}
function step(cmd: string, argv: string[]) {
  const result = spawnSync(cmd, argv, { cwd: REPO, stdio: "inherit", env });
  if (result.status !== 0) fail(`${cmd} ${argv.join(" ")} failed`);
}

interface Entry {
  readonly branch: string;
  readonly order: number[];
  readonly name: string;
  readonly pr?: number;
  readonly oldTip: string;
  newTip?: string;
  dropped?: string;
}

const compareOrder = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
};

function listEntries(): Entry[] {
  const refs = git("for-each-ref", "--format=%(refname:strip=3) %(objectname)", "refs/remotes/origin/fork/");
  const entries: Entry[] = [];
  const misnamed: string[] = [];
  for (const line of refs.split("\n").filter(Boolean)) {
    const [branch, sha] = line.split(" ");
    const match = /^fork\/(\d+(?:\.\d+)*)-(.+)$/.exec(branch);
    if (!match) {
      misnamed.push(branch);
      continue;
    }
    const pr = /^pr-(\d+)$/.exec(match[2]);
    entries.push({
      branch,
      order: match[1].split(".").map(Number),
      name: match[2],
      ...(pr ? { pr: Number(pr[1]) } : {}),
      oldTip: sha,
    });
  }
  // Skipping one silently left a finished feature out of every build, so a misnamed topic stops the sync.
  if (misnamed.length)
    fail(
      `fork/ branches that don't match fork/<order>-<name>:\n  ${misnamed.join("\n  ")}\n` +
        `Rename each to fork/<next free order>-<name> to ship it, or to hold/<name> to keep it out, then rerun.`,
    );
  return entries.sort((a, b) => compareOrder(a.order, b.order));
}

const parentOf = (entry: Entry, entries: Entry[]) =>
  entry.order.length === 1
    ? undefined
    : entries.find((other) => compareOrder(other.order, entry.order.slice(0, -1)) === 0);

function finishInProgress(kind: "rebase" | "merge", label: string) {
  // rerere.autoUpdate stages recorded resolutions; anything still unmerged needs a human.
  for (;;) {
    const gitDir = git("rev-parse", "--absolute-git-dir");
    const inProgress =
      kind === "rebase"
        ? existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))
        : existsSync(join(gitDir, "MERGE_HEAD"));
    if (!inProgress) return;
    const unmerged = git("diff", "--name-only", "--diff-filter=U");
    if (unmerged) {
      exec("git", [kind, "--abort"]);
      fail(`${label}: conflicts rerere couldn't resolve in\n  ${unmerged.split("\n").join("\n  ")}`);
    }
    const next = exec("git", kind === "rebase" ? ["rebase", "--continue"] : ["commit", "--no-edit"], {
      env: { ...env, GIT_EDITOR: "true" },
    });
    if (!next.ok && kind === "merge") fail(`${label}: ${next.err || next.out}`);
    report.push(`${label}: reused a recorded conflict resolution`);
  }
}

function sync() {
  // First, so a missing file fails before anything changes.
  const notes = dryRun ? "" : releaseNotes();
  if (git("status", "--porcelain", "--untracked-files=no")) fail(`${REPO} has uncommitted changes`);
  const repoSync = exec("gh", ["repo", "sync", FORK_REPO, "-b", "main"]);
  if (!repoSync.ok) report.push(`couldn't sync ${FORK_REPO} main: ${repoSync.err}`);
  git("fetch", "--quiet", "upstream", "main");
  git("fetch", "--quiet", "--prune", "origin");
  const upstreamMain = reviewed ? reviewedCommit("upstream") : git("rev-parse", "upstream/main");
  // A topic or PR on newer upstream would bring in upstream commits past the pin.
  const checkUpstreamBase = (entry: Entry, tip: string) => {
    if (!isAncestor(git("merge-base", tip, "upstream/main"), upstreamMain))
      fail(`${entry.branch} sits on upstream newer than the reviewed ${upstreamMain.slice(0, 12)}; run review again`);
  };
  updateMainCheckout(upstreamMain);
  const entries = listEntries();

  for (const entry of entries) {
    if (entry.pr !== undefined) {
      const state = exec("gh", ["pr", "view", String(entry.pr), "-R", UPSTREAM_REPO, "--json", "state", "-q", ".state"]);
      if (!state.ok) fail(`${entry.branch}: can't read PR #${entry.pr}: ${state.err}`);
      if (state.out !== "OPEN") {
        entry.dropped = `PR #${entry.pr} is ${state.out.toLowerCase()}`;
        continue;
      }
      if (reviewed) entry.newTip = reviewedCommit(`pr-${entry.pr}`);
      else {
        git("fetch", "--quiet", "upstream", `pull/${entry.pr}/head`);
        entry.newTip = git("rev-parse", "FETCH_HEAD");
      }
      checkUpstreamBase(entry, entry.newTip);
      continue;
    }
    checkUpstreamBase(entry, entry.oldTip);
    const parent = parentOf(entry, entries);
    const base = parent?.newTip ?? upstreamMain;
    // Detached, since another worktree of this repo may have the topic branch checked out.
    git("switch", "--quiet", "--detach", entry.oldTip);
    // A stacked topic sits on its parent's previous tip; move only its own commits.
    const oldBase = parent ? git("merge-base", entry.oldTip, parent.oldTip) : undefined;
    const rebase = exec("git", oldBase ? ["rebase", "--onto", base, oldBase] : ["rebase", base], {
      env: { ...env, GIT_EDITOR: "true" },
    });
    if (!rebase.ok) finishInProgress("rebase", `rebasing ${entry.branch}`);
    stripNotes(entry.branch, base);
    entry.newTip = git("rev-parse", "HEAD");
    if (entry.newTip === base) entry.dropped = "all of its commits are upstream";
  }

  git("switch", "--quiet", "--force-create", INTEGRATION, upstreamMain);
  for (const entry of entries) {
    if (entry.dropped || !entry.newTip) continue;
    const merge = exec("git", ["merge", "--no-ff", "--no-edit", "-m", `fork: merge ${entry.branch}`, entry.newTip]);
    if (!merge.ok) finishInProgress("merge", `merging ${entry.branch}`);
  }

  // vp comes from node_modules, which a run removes after it releases to save disk.
  if (!existsSync(join(REPO, "node_modules/.bin/vp"))) step("pnpm", ["install", "--frozen-lockfile"]);
  step("vp", ["install"]);
  check();

  for (const entry of entries) {
    if (entry.dropped) report.push(`drop ${entry.branch}: ${entry.dropped}`);
    else if (entry.newTip !== entry.oldTip) report.push(`update ${entry.branch}`);
  }
  report.push(`${INTEGRATION} = upstream ${upstreamMain.slice(0, 10)} + ${entries.filter((e) => !e.dropped).length} branches`);
  if (dryRun) return;

  pushed = true;
  for (const entry of entries) {
    if (entry.dropped) git("push", "--quiet", "origin", "--delete", entry.branch);
    else if (entry.newTip !== entry.oldTip)
      git("push", "--quiet", `--force-with-lease=${entry.branch}:${entry.oldTip}`, "origin", `${entry.newTip}:refs/heads/${entry.branch}`);
  }
  git("push", "--quiet", "--force", "origin", INTEGRATION);

  const { version, assets } = publish(build(), notes);
  const apk = buildAndroid(version);
  if (apk) assets.push(apk);
  const release = exec("gh", [
    "release", "create", `v${version}`, "-R", FORK_REPO, "--target", git("rev-parse", INTEGRATION),
    "--title", `${PRODUCT_NAME} ${version}`, "--notes", notes, ...assets,
  ]);
  if (!release.ok) fail(`couldn't create the v${version} release: ${release.err}`);
  report.push(`released v${version} on ${FORK_REPO}`);
  if (isRunning(APP_ID)) report.push(`${PRODUCT_NAME} offers the update to restart into within a few minutes`);
  else copyApp(newestFeedZip());
  // A pin serves one sync; the next --reviewed run needs a fresh review.
  clearReview();
}

const isAncestor = (commit: string, of: string) => exec("git", ["merge-base", "--is-ancestor", commit, of]).ok;

const reviewedCommit = (name: string) => {
  const ref = exec("git", ["rev-parse", "--verify", "--quiet", `${REVIEW_REFS}/${name}^{commit}`]);
  return ref.ok ? ref.out : fail(`nothing reviewed for ${name}; run \`node fork-sync.ts review\` first`);
};

const clearReview = () => {
  for (const ref of lines(git("for-each-ref", "--format=%(refname)", `${REVIEW_REFS}/`))) git("update-ref", "-d", ref);
};

/**
 * Pins upstream main (or an older upstream commit) and every tracked PR head for `--reviewed`, and
 * prints what they add since the last release. Reads git only, so none of the new code runs.
 */
function review(upstreamCommit = "upstream/main") {
  git("fetch", "--quiet", "upstream", "main");
  git("fetch", "--quiet", "--prune", "origin");
  const last = lastBuild();
  const { base, merges } = buildParts(`${last}^{commit}`);
  const upstream = git("rev-parse", "--verify", `${upstreamCommit}^{commit}`);
  if (!isAncestor(upstream, "upstream/main")) fail(`${upstreamCommit} isn't on upstream main`);
  clearReview();
  git("update-ref", `${REVIEW_REFS}/upstream`, upstream);
  const short = (sha: string) => sha.slice(0, 12);
  console.log(`New code since ${last}, pinned for --reviewed:`);
  console.log(`- upstream main, ${git("rev-list", "--count", `${base}..${upstream}`)} commits: git log -p ${short(base)}..${short(upstream)}`);
  const entries = listEntries();
  const fork: string[] = [];
  for (const entry of entries) {
    const released = merges.get(entry.branch);
    if (entry.pr === undefined) {
      // Marc's own commits need no scan, but the notes cover them. By patch-id, so rebases don't count.
      const parent = parentOf(entry, entries);
      const limit = git("merge-base", entry.oldTip, parent?.oldTip ?? "upstream/main");
      const subjects = released
        ? lines(git("cherry", "-v", `${released}^2`, entry.oldTip, limit)).filter((line) => line.startsWith("+")).map((line) => line.slice(43))
        : lines(git("log", "--reverse", "--no-merges", "--format=%s", `${limit}..${entry.oldTip}`));
      for (const subject of subjects) fork.push(`- ${entry.branch}${released ? "" : " (new)"}: ${subject}`);
      continue;
    }
    const state = exec("gh", ["pr", "view", String(entry.pr), "-R", UPSTREAM_REPO, "--json", "state", "-q", ".state"]);
    if (state.ok && state.out !== "OPEN") {
      fork.push(`- ${entry.branch}: PR #${entry.pr} is ${state.out.toLowerCase()}, so the sync drops it`);
      continue;
    }
    git("fetch", "--quiet", "upstream", `pull/${entry.pr}/head`);
    const head = git("rev-parse", "FETCH_HEAD");
    git("update-ref", `${REVIEW_REFS}/pr-${entry.pr}`, head);
    console.log(
      released && git("rev-parse", `${released}^2`) === head
        ? `- ${entry.branch}: PR #${entry.pr} is unchanged`
        : `- ${entry.branch}: PR #${entry.pr}: git diff ${short(upstream)}...${short(head)}`,
    );
  }
  for (const branch of merges.keys()) if (!entries.some((entry) => entry.branch === branch)) fork.push(`- ${branch}: deleted`);
  console.log(`\nFork changes since ${last}, for the release notes:\n${fork.length > 0 ? fork.join("\n") : "- none"}`);
}

/** The upstream commit a build starts from and the merge commit of each topic in it. */
function buildParts(build: string) {
  const base = git("rev-list", "--first-parent", "--invert-grep", "--grep=^fork: merge fork/", "-n1", build);
  const merges = new Map(
    lines(git("log", "--first-parent", "--format=%H %s", `${base}..${build}`)).map(
      (line) => [line.slice(41).replace("fork: merge ", ""), line.slice(0, 40)] as const,
    ),
  );
  return { base, merges };
}

/** The `--notes` file: a short bullet list of what's noteworthy since the last release, one line each. */
function releaseNotes(): string {
  const index = args.indexOf("--notes");
  const file = index >= 0 ? args[index + 1] : undefined;
  if (!file || !existsSync(file))
    fail("pass --notes <file>: a short bullet list of what's noteworthy since the last release, from what `review` prints");
  const notes = readFileSync(file!, "utf8").trim();
  if (!notes) fail(`${file} is empty`);
  return notes.replace(/(^|[\s(])@([\w-]+(?:\/[\w.-]+)?)/g, "$1`@$2`"); // a bare @name in a release notifies that user
}

const lines = (output: string) => output.split("\n").filter(Boolean);

/** The latest release's tag; before the first release, the last pushed build. */
function lastBuild(): string {
  const latest = exec("gh", ["release", "view", "-R", FORK_REPO, "--json", "tagName", "-q", ".tagName"]);
  if (!latest.ok) return `origin/${INTEGRATION}`;
  git("fetch", "--quiet", "origin", "tag", latest.out);
  return latest.out;
}

function stripNotes(branch: string, base: string) {
  for (;;) {
    const notes = git("log", "--format=%H", "--fixed-strings", `--grep=${NOTES_SUBJECT}`, `${base}..HEAD`)
      .split("\n")
      .find((sha) => sha && git("log", "-1", "--format=%s", sha) === NOTES_SUBJECT);
    if (!notes) return;
    const rebase = exec("git", ["rebase", "--onto", `${notes}^`, notes], { env: { ...env, GIT_EDITOR: "true" } });
    if (!rebase.ok) finishInProgress("rebase", `removing the notes commit from ${branch}`);
    report.push(`${branch}: removed the "${NOTES_SUBJECT}" commit`);
  }
}

function updateMainCheckout(upstreamMain: string) {
  const inMain = (...argv: string[]) => exec("git", ["-C", MAIN_CHECKOUT, ...argv]);
  if (inMain("branch", "--show-current").out !== "main") return report.push(`${MAIN_CHECKOUT} isn't on main; left as is`);
  if (inMain("status", "--porcelain", "--untracked-files=no").out) return report.push(`${MAIN_CHECKOUT} has uncommitted changes; main left as is`);
  if (inMain("merge-base", "--is-ancestor", upstreamMain, "HEAD").ok) return;
  if (!inMain("rebase", upstreamMain).ok) {
    inMain("rebase", "--abort");
    return report.push(`couldn't rebase ${MAIN_CHECKOUT} main onto upstream; left as is`);
  }
  report.push(`${MAIN_CHECKOUT} main rebased onto upstream`);
}

function check() {
  // A React Compiler bailout still builds but can crash the app (an unmemoized ChatView loops), and
  // check-changed only runs this test when it sits beside a change.
  const compiled = spawnSync("vp", ["test", "run", "src/reactCompilerCoverage.test.ts"], { cwd: join(REPO, "apps/web"), env, encoding: "utf8" });
  if (compiled.status !== 0) {
    process.stdout.write(compiled.stdout ?? "");
    fail("the React Compiler skips a web file; see the reactCompilerCoverage test output above");
  }
  // A topic that changes a shared package's manifest runs every test beside it, which outlasts
  // check-changed's 15-minute default on a busy Mac.
  const result = spawnSync("node", ["scripts/check-changed.ts", "--timeout", "2400", "upstream/main"], { cwd: REPO, env, encoding: "utf8" });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.status === 0) return;
  const output = `${result.stdout}\n${result.stderr}`;
  const timedOut = [...output.matchAll(/^\s+TIMEOUT\s+([a-z:]+)/gm)].map((match) => match[1]);
  if (timedOut.length > 0) fail(`checks timed out: ${timedOut.join(", ")}`);
  const failedSteps = [...output.matchAll(/^\s+FAIL\s+([a-z:]+)/gm)].map((match) => match[1]);
  if (failedSteps.some((name) => name !== "test")) fail(`checks failed: ${failedSteps.join(", ")}`);
  const failedTests = [...new Set([...output.matchAll(/^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+ > .+)$/gm)].map((match) => match[1].trim()))];
  const known = readFileSync(new URL("known-test-failures.txt", import.meta.url), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const unknown = failedTests.filter((test) => !known.some((entry) => test.includes(entry)));
  if (failedTests.length === 0 || unknown.length > 0)
    fail(`tests failed:\n  ${(unknown.length > 0 ? unknown : ["(couldn't read failing tests)"]).join("\n  ")}`);
  report.push(`ignored ${failedTests.length} known test failure(s)`);
}

/** Builds and signs the app; every build gets a newer version so the updater offers it. */
function build(): { app: string; version: string } {
  const base = JSON.parse(readFileSync(join(REPO, "apps/server/package.json"), "utf8")).version.split("-")[0];
  const version = `${base}-marc.${new Date().toISOString().replace(/\D/g, "").slice(0, 12)}`;
  rmSync(join(REPO, "release"), { recursive: true, force: true });
  const result = spawnSync("node", ["scripts/build-desktop-artifact.ts", "--platform", "mac", "--target", "zip"], {
    cwd: REPO,
    stdio: "inherit",
    // The update repository points the app's release-notes links at this fork's releases.
    env: { ...env, T3CODE_DESKTOP_APP_ID: APP_ID, T3CODE_DESKTOP_PRODUCT_NAME: PRODUCT_NAME, T3CODE_DESKTOP_VERSION: version, T3CODE_DESKTOP_UPDATE_REPOSITORY: FORK_REPO },
  });
  if (result.status !== 0) fail("desktop build failed");
  // The build keeps only the zip; unpack it to add the feed and sign.
  const built = readdirSync(join(REPO, "release")).find((file) => file.endsWith(".zip"));
  if (!built) fail(`no .zip in ${join(REPO, "release")}`);
  const unpacked = join(REPO, "release", "unpacked");
  step("ditto", ["-x", "-k", join(REPO, "release", built!), unpacked]);
  const app = join(unpacked, `${PRODUCT_NAME}.app`);
  if (!existsSync(app)) fail(`no ${PRODUCT_NAME}.app in ${built}`);
  writeFileSync(
    join(app, "Contents/Resources/app-update.yml"),
    // GitHub's asset host answers multi-range requests with 501, which would cost every differential update.
    `provider: generic\nurl: ${FEED_URL}\nuseMultipleRangeRequest: false\nupdaterCacheDirName: t3code-marc-updater\n`,
  );
  step("codesign", ["--force", "--deep", "--keychain", SIGNING_KEYCHAIN, "--sign", signingIdentity(), app]);
  return { app, version };
}

/**
 * Builds the release APK for 64-bit ARM phones as the same version, or reports why not: the Mac
 * release ships either way.
 */
function buildAndroid(version: string): string | null {
  const mobile = join(REPO, "apps/mobile");
  const android = join(mobile, "android");
  const androidEnv = {
    ...env,
    // A scheduled run doesn't get the login shell's ANDROID_HOME; Android Studio installs the SDK here.
    ANDROID_HOME: env.ANDROID_HOME ?? join(homedir(), "Library/Android/sdk"),
    APP_VARIANT: "production",
    EXPO_NO_GIT_STATUS: "1",
    T3CODE_MOBILE_APP_NAME: PRODUCT_NAME,
    T3CODE_MOBILE_ANDROID_PACKAGE: ANDROID_PACKAGE,
    T3CODE_MOBILE_VERSION: version,
    // Android only installs a higher version code; minutes since 1970 fit its 32 bits until 6053.
    T3CODE_MOBILE_ANDROID_VERSION_CODE: String(Math.floor(Date.now() / 60_000)),
    T3CODE_MOBILE_UPDATE_REPOSITORY: FORK_REPO,
    // Upstream's over-the-air updates would replace the fork's JavaScript with upstream's.
    T3CODE_MOBILE_UPDATES_ENABLED: "0",
  };
  const run = (cmd: string, argv: string[], cwd: string) =>
    spawnSync(cmd, argv, { cwd, stdio: "inherit", env: androidEnv }).status === 0;
  if (!existsSync(ANDROID_KEYSTORE)) {
    if (!run("keytool", [
      "-genkeypair", "-keystore", ANDROID_KEYSTORE, "-storetype", "PKCS12", "-alias", ANDROID_KEY_ALIAS,
      "-keyalg", "RSA", "-keysize", "4096", "-validity", "36500", "-dname", `CN=${SIGNING_NAME}`,
      "-storepass", ANDROID_KEY_PASSWORD, "-keypass", ANDROID_KEY_PASSWORD,
    ], META)) {
      report.push("Android: couldn't create the signing key, so the release has no APK");
      return null;
    }
    report.push(`created the Android signing key in ${ANDROID_KEYSTORE}; install the APK once by hand`);
  }
  const built =
    run("vp", ["exec", "expo", "prebuild", "--clean", "--platform", "android", "--no-install"], mobile) &&
    run(join(android, "gradlew"), [
      "app:assembleRelease", "-PreactNativeArchitectures=arm64-v8a",
      `-Pandroid.injected.signing.store.file=${ANDROID_KEYSTORE}`,
      `-Pandroid.injected.signing.store.password=${ANDROID_KEY_PASSWORD}`,
      `-Pandroid.injected.signing.key.alias=${ANDROID_KEY_ALIAS}`,
      `-Pandroid.injected.signing.key.password=${ANDROID_KEY_PASSWORD}`,
    ], android);
  // The Gradle daemon and its Kotlin daemons stay resident for hours and hold several GB.
  if (existsSync(join(android, "gradlew"))) run(join(android, "gradlew"), ["--stop"], android);
  const output = join(android, "app/build/outputs/apk/release/app-release.apk");
  if (!built || !existsSync(output)) {
    report.push("Android: the APK build failed, so the release has no APK");
    return null;
  }
  mkdirSync(FEED_DIR, { recursive: true });
  const apk = join(FEED_DIR, `T3-Code-Marc-${version}-arm64.apk`);
  step("cp", [output, apk]);
  return apk;
}

/** For a release whose Android build failed: builds the checkout as its version and attaches the APK. */
function attachApk() {
  const tag = exec("gh", ["release", "view", "-R", FORK_REPO, "--json", "tagName", "-q", ".tagName"]);
  if (!tag.ok) fail(`couldn't read the latest release: ${tag.err}`);
  const apk = buildAndroid(tag.out.replace(/^v/, "")) ?? fail("the APK build failed");
  const upload = exec("gh", ["release", "upload", tag.out, "-R", FORK_REPO, "--clobber", apk]);
  if (!upload.ok) fail(`couldn't attach the APK to ${tag.out}: ${upload.err}`);
  report.push(`attached ${basename(apk)} to ${tag.out}`);
}

/** Creates the local signing identity on first use; it must stay the same across builds. */
function signingIdentity(): string {
  if (!existsSync(SIGNING_KEYCHAIN)) {
    const dir = mkdtempSync(join(tmpdir(), "t3-marc-signing-"));
    try {
      const openssl = existsSync("/opt/homebrew/bin/openssl") ? "/opt/homebrew/bin/openssl" : "openssl";
      step(openssl, [
        "req", "-x509", "-newkey", "rsa:3072", "-nodes", "-days", "36500", "-subj", `/CN=${SIGNING_NAME}`,
        "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
        "-addext", "basicConstraints=critical,CA:false",
        "-addext", "keyUsage=critical,digitalSignature",
        "-addext", "extendedKeyUsage=critical,codeSigning",
      ]);
      step(openssl, ["pkcs12", "-export", "-legacy", "-inkey", join(dir, "key.pem"), "-in", join(dir, "cert.pem"), "-out", join(dir, "id.p12"), "-passout", "pass:t3marc"]);
      step("security", ["create-keychain", "-p", "", SIGNING_KEYCHAIN]);
      step("security", ["set-keychain-settings", SIGNING_KEYCHAIN]);
      step("security", ["unlock-keychain", "-p", "", SIGNING_KEYCHAIN]);
      step("security", ["import", join(dir, "id.p12"), "-k", SIGNING_KEYCHAIN, "-P", "t3marc", "-T", "/usr/bin/codesign"]);
      exec("security", ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", "", SIGNING_KEYCHAIN]);
      report.push(`created the signing identity in ${SIGNING_KEYCHAIN}; install once by hand to switch to it`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  exec("security", ["unlock-keychain", "-p", "", SIGNING_KEYCHAIN]);
  const identity = /\b([0-9A-F]{40})\b/.exec(exec("security", ["find-identity", "-p", "codesigning", SIGNING_KEYCHAIN]).out)?.[1];
  return identity ?? fail(`no signing identity in ${SIGNING_KEYCHAIN}`);
}

/**
 * Zips the app for the updater with a blockmap, so an update downloads only the changed parts of the
 * zip, puts the app in a dmg for first installs, and writes latest-mac.yml,
 * keeping the previous build in feed/. The zip URL is absolute, so an updater that read the yml
 * keeps downloading that release's zip even after a newer release becomes the latest.
 */
function publish({ app, version }: { app: string; version: string }, notes: string) {
  mkdirSync(FEED_DIR, { recursive: true });
  const name = `T3-Code-Marc-${version}-${process.arch}`;
  const zip = join(FEED_DIR, `${name}.zip`);
  step("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zip]);
  const blockmap = `${zip}.blockmap`;
  const buildBlockMap = createRequire(realpathSync(join(REPO, "apps/desktop/node_modules/electron-builder/package.json")))
    .resolve("app-builder-lib/out/targets/blockmap/blockmap");
  step("node", ["-e", "require(process.argv[1]).buildBlockMap(process.argv[2], 'gzip', process.argv[3])", buildBlockMap, zip, blockmap]);
  const dmg = join(FEED_DIR, `${name}.dmg`);
  const stage = mkdtempSync(join(tmpdir(), "t3-marc-dmg-"));
  try {
    step("ditto", [app, join(stage, basename(app))]);
    symlinkSync("/Applications", join(stage, "Applications"));
    const createDmg = ["create", "-volname", PRODUCT_NAME, "-srcfolder", stage, "-format", "UDZO", "-ov", dmg];
    // hdiutil sometimes fails with "Directory not empty" on a fine stage; a second try succeeds.
    if (spawnSync("hdiutil", createDmg, { cwd: REPO, stdio: "inherit", env }).status !== 0) {
      rmSync(dmg, { force: true });
      step("hdiutil", createDmg);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const sha512 = createHash("sha512").update(readFileSync(zip)).digest("base64");
  const size = statSync(zip).size;
  const url = `https://github.com/${FORK_REPO}/releases/download/v${version}/${name}.zip`;
  const yml = join(FEED_DIR, "latest-mac.yml");
  // The app shows the last eight lines, last first; reversed, it shows the first eight as written.
  const appNotes = notes.split("\n").toReversed().join("\n");
  writeFileSync(
    yml,
    // A JSON string is a valid YAML scalar.
    `version: ${version}\nfiles:\n  - url: ${url}\n    sha512: ${sha512}\n    size: ${size}\npath: ${url}\nsha512: ${sha512}\nreleaseDate: '${new Date().toISOString()}'\nreleaseNotes: ${JSON.stringify(appNotes)}\n`,
  );
  for (const old of feedBuilds().slice(2)) {
    rmSync(join(FEED_DIR, `${old}.zip`), { force: true });
    rmSync(join(FEED_DIR, `${old}.zip.blockmap`), { force: true });
    rmSync(join(FEED_DIR, `${old}.dmg`), { force: true });
    rmSync(join(FEED_DIR, `${old}.apk`), { force: true });
  }
  return { version, assets: [zip, blockmap, dmg, yml] };
}

/** Build names in feed/, newest first. */
const feedBuilds = () =>
  existsSync(FEED_DIR)
    ? readdirSync(FEED_DIR)
        .filter((file) => file.endsWith(".zip"))
        .sort((a, b) => statSync(join(FEED_DIR, b)).mtimeMs - statSync(join(FEED_DIR, a)).mtimeMs)
        .map((file) => file.slice(0, -".zip".length))
    : [];

function newestFeedZip(): string {
  const build = feedBuilds()[0];
  return build ? join(FEED_DIR, `${build}.zip`) : fail(`no build in ${FEED_DIR} yet`);
}

const isRunning = (bundleId: string) =>
  exec("osascript", ["-e", `application id "${bundleId}" is running`]).out === "true";

function install() {
  const zip = newestFeedZip();
  if (isRunning(OFFICIAL_APP_ID)) fail("Quit T3 Code first; both apps share one data folder and one instance lock.");
  if (isRunning(APP_ID)) {
    exec("osascript", ["-e", `tell application id "${APP_ID}" to quit`]);
    for (let i = 0; i < 30 && isRunning(APP_ID); i++) spawnSync("sleep", ["1"]);
    if (isRunning(APP_ID)) fail(`${PRODUCT_NAME} didn't quit`);
  }
  copyApp(zip);
  spawnSync("open", [INSTALL_PATH]);
}

function copyApp(zip: string) {
  const dir = mkdtempSync(join(tmpdir(), "t3-marc-install-"));
  try {
    step("ditto", ["-x", "-k", zip, dir]);
    step("rm", ["-rf", INSTALL_PATH]);
    step("ditto", [join(dir, `${PRODUCT_NAME}.app`), INSTALL_PATH]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  report.push(`installed ${basename(zip)} to ${INSTALL_PATH}`);
  for (const legacy of LEGACY_INSTALL_PATHS) {
    if (!existsSync(legacy)) continue;
    const id = exec("defaults", ["read", join(legacy, "Contents/Info"), "CFBundleIdentifier"]).out;
    if (id !== APP_ID) continue;
    step("rm", ["-rf", legacy]);
    report.push(`removed ${legacy}`);
  }
}

/** Serves feed/ to builds whose updater still reads 127.0.0.1; loopback only. */
function serve() {
  createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname.slice(1));
    const file = join(FEED_DIR, name);
    if (request.method !== "GET" || !name || name !== basename(name) || !existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Length": statSync(file).size, "Cache-Control": "no-store" });
    createReadStream(file).pipe(response);
  }).listen(FEED_PORT, "127.0.0.1", () => console.log(`serving ${FEED_DIR} on http://127.0.0.1:${FEED_PORT}`));
}

try {
  // The retired com.fluidsonic.t3marc.install LaunchAgent still calls `install --auto` until unloaded.
  if (args.includes("--auto")) process.exit(0);
  if (args[0] === "serve") serve();
  else {
    if (args[0] === "install") install();
    else if (args[0] === "review") review(args[1]);
    else if (args[0] === "apk") attachApk();
    else sync();
    console.log(`\nfork-sync: ok\n${report.map((line) => `- ${line}`).join("\n")}`);
  }
} catch (error) {
  if (!(error instanceof SyncError)) throw error;
  console.error(`\nfork-sync: FAILED\n${error.message}\n${report.map((line) => `- ${line}`).join("\n")}`);
  console.error(pushed ? "Branches were pushed before the failure." : "Nothing was pushed or installed.");
  process.exit(1);
}
