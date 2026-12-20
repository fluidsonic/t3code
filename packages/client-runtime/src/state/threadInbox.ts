// oxlint-disable effecttsgo/global-timers -- Shelf placement timers run in web and native clients, outside an Effect runtime.
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import { toSortableTimestamp } from "./threadSort.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

type WorkingThreadInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
>;

export function isThreadWorking(thread: WorkingThreadInput): boolean {
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  return isThreadRunWorking(thread);
}

/** Like `isThreadWorking`, but a pending guest request does not pause the run itself. */
export function isThreadRunWorking(thread: WorkingThreadInput): boolean {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return false;
  if (thread.pendingSubagentRequest != null) return false;
  if (thread.remoteWorking) return true;
  if (!threadRuntimeIsActive(thread.runtime) && thread.runtime?.status !== "idle") return false;
  return !hasReadyPlan(thread);
}

function hasReadyPlan(
  thread: Pick<
    WorkingThreadInput,
    "interactionMode" | "hasActionableProposedPlan" | "latestRun" | "runtime"
  >,
): boolean {
  if (thread.interactionMode !== "plan" || !thread.hasActionableProposedPlan) return false;
  const run = thread.latestRun;
  return (
    run !== null &&
    run.status !== "preparing" &&
    run.status !== "queued" &&
    run.status !== "starting" &&
    run.status !== "running" &&
    run.status !== "waiting" &&
    thread.runtime?.activeRunId !== run.runId
  );
}

/** The thread waits on the user: an approval, a question, a plan to implement, or a guest. */
export function threadNeedsInput(thread: WorkingThreadInput): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    hasReadyPlan(thread)
  );
}

/**
 * A thread its own client is launching reads as preparing until its first run lands.
 * The server commits the thread before its run, so the list would otherwise place it twice.
 */
export function asLaunchingThread<T extends EnvironmentThreadShell>(thread: T): T {
  if (thread.latestRun !== null || thread.runtime !== null) return thread;
  return {
    ...thread,
    runtime: {
      status: "preparing",
      activeRunId: null,
      providerInstanceId: thread.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: thread.updatedAt,
    },
  };
}

type TrackedInboxThread = WorkingThreadInput &
  Pick<EnvironmentThreadShell, "id" | "environmentId" | "latestRun"> &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "deletedAt"
      | "pinnedAt"
      | "settledOverride"
      | "settledAt"
      | "snoozedAt"
      | "snoozedUntil"
      | "pendingGuestMessageCount"
    >
  >;

type ThreadKeyInput = Pick<EnvironmentThreadShell, "environmentId" | "id">;

/**
 * How long a thread that stopped working keeps reading as working. An orchestrator
 * run can end moments before its continuation starts, so clients wait this long
 * before treating the thread as done.
 */
const WORKING_EXIT_GRACE_MS = 2_000;

/**
 * A run that ended this long ago has no continuation about to start, so its thread gets no
 * grace. A client sees this for work that ended while it was closed or disconnected; the
 * margin is wide so a client clock that runs ahead of the server does not cancel the grace.
 */
const STALE_EXIT_MS = 60_000;

/**
 * Keep one at module scope so placement survives routes that unmount the list. Call
 * `observe` when the shells or the snapshot version change, or with null while the beta
 * is off. Its result stays fixed, so a list built from it can be cached.
 */
interface InboxTrackState {
  working: boolean;
  deadline: number | null;
  hasPlacement: boolean;
  archivedAt: string | null;
  deletedAt: string | null;
  pinnedAt: string | null;
  settledOverride: string | null;
  settledAt: string | null;
  snoozedAt: string | null;
  snoozedUntil: string | null;
  endedAtIso: string | null;
  endedAt: number | null;
  epoch: number;
}

export function createWorkingExitTracker() {
  const keyOf = (thread: ThreadKeyInput) => `${thread.environmentId}:${thread.id}`;
  const states = new Map<string, InboxTrackState>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;
  let observeEpoch = 0;
  let lastObserved: {
    readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
  } | null = null;
  const now = () => {
    // oxlint-disable-next-line effecttsgo/global-date -- The grace deadline is wall-clock time shared by web and native clients.
    return Date.now();
  };
  const schedule = (knownNext?: number) => {
    let next = knownNext;
    if (next === undefined) {
      next = Infinity;
      for (const state of states.values()) {
        if (state.deadline !== null && state.deadline < next) next = state.deadline;
      }
    }
    if (next === Infinity) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        const at = now();
        for (const state of states.values()) {
          if (state.deadline !== null && state.deadline <= at) {
            state.working = false;
            state.deadline = null;
          }
        }
        lastObserved = null;
        schedule();
        version++;
        for (const listener of listeners) listener();
      },
      Math.max(0, next - now()),
    );
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => version,
    observe(threads: readonly TrackedInboxThread[] | null): {
      readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
    } {
      if (threads === null) {
        clearTimeout(timer);
        timer = undefined;
        states.clear();
        lastObserved = null;
        return { isWorking: isThreadWorking };
      }
      observeEpoch += 1;
      const epoch = observeEpoch;
      const initialStateCount = states.size;
      let seenExisting = 0;
      let sawDuplicate = false;
      let workingChanged = false;
      let nextDeadline = Infinity;
      const at = now();
      let observedAt: string | undefined;
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        const key = keyOf(thread);
        const previous = states.get(key);
        if (previous !== undefined) {
          if (previous.epoch === epoch) sawDuplicate = true;
          else seenExisting += 1;
        }
        const actual = isThreadWorking(thread);
        const hasPlacement = actual || previous?.working === true;
        const archivedAt = hasPlacement ? (thread.archivedAt ?? null) : null;
        const deletedAt = hasPlacement ? (thread.deletedAt ?? null) : null;
        const pinnedAt = hasPlacement ? (thread.pinnedAt ?? null) : null;
        const settledOverride = hasPlacement ? (thread.settledOverride ?? null) : null;
        const settledAt = hasPlacement ? (thread.settledAt ?? null) : null;
        const snoozedAt = hasPlacement ? (thread.snoozedAt ?? null) : null;
        const snoozedUntil = hasPlacement ? (thread.snoozedUntil ?? null) : null;
        const completedAtIso = thread.latestRun?.completedAt ?? null;
        const endedAt =
          previous !== undefined && previous.endedAtIso === completedAtIso
            ? previous.endedAt
            : toSortableTimestamp(completedAtIso ?? undefined);
        let deadline: number | null = null;
        if (!actual && previous?.working) {
          const actionable =
            threadNeedsInput(thread) ||
            thread.runtime?.lastError != null ||
            thread.latestRun?.status === "failed";
          const moved =
            !previous.hasPlacement ||
            previous.archivedAt !== archivedAt ||
            previous.deletedAt !== deletedAt ||
            previous.pinnedAt !== pinnedAt ||
            previous.settledOverride !== settledOverride ||
            previous.settledAt !== settledAt ||
            previous.snoozedAt !== snoozedAt ||
            previous.snoozedUntil !== snoozedUntil;
          const excluded =
            thread.archivedAt != null ||
            thread.deletedAt != null ||
            thread.pinnedAt != null ||
            thread.settledOverride === "settled" ||
            effectiveSnoozed(thread, {
              // oxlint-disable-next-line effecttsgo/global-date -- Snooze checks compare wall-clock ISO times.
              now: (observedAt ??= new Date(at).toISOString()),
            });
          // A run end already seen while the thread kept working (background subagents) is not stale.
          const endedLongAgo =
            endedAt !== null && endedAt <= at - STALE_EXIT_MS && previous.endedAt !== endedAt;
          if (!actionable && !moved && !excluded && !endedLongAgo) {
            deadline = previous.deadline ?? at + WORKING_EXIT_GRACE_MS;
          }
        }
        if (deadline !== null && deadline <= at) deadline = null;
        const working = actual || deadline !== null;
        if (deadline !== null && deadline < nextDeadline) nextDeadline = deadline;
        if (previous === undefined) {
          workingChanged = true;
          states.set(key, {
            working,
            deadline,
            hasPlacement,
            archivedAt,
            deletedAt,
            pinnedAt,
            settledOverride,
            settledAt,
            snoozedAt,
            snoozedUntil,
            endedAtIso: completedAtIso,
            endedAt,
            epoch,
          });
        } else {
          if (previous.working !== working) workingChanged = true;
          previous.working = working;
          previous.deadline = deadline;
          previous.hasPlacement = hasPlacement;
          previous.archivedAt = archivedAt;
          previous.deletedAt = deletedAt;
          previous.pinnedAt = pinnedAt;
          previous.settledOverride = settledOverride;
          previous.settledAt = settledAt;
          previous.snoozedAt = snoozedAt;
          previous.snoozedUntil = snoozedUntil;
          previous.endedAtIso = completedAtIso;
          previous.endedAt = endedAt;
          previous.epoch = epoch;
        }
      }
      if (seenExisting < initialStateCount) {
        for (const [key, state] of states) {
          if (state.epoch !== epoch) {
            states.delete(key);
            workingChanged = true;
          }
        }
      }
      schedule(sawDuplicate ? undefined : nextDeadline);
      if (lastObserved !== null && !workingChanged) return lastObserved;
      const observedWorking = new Map<string, boolean>();
      for (const [key, state] of states) observedWorking.set(key, state.working);
      lastObserved = {
        isWorking: (thread) => observedWorking.get(keyOf(thread)) ?? isThreadWorking(thread),
      };
      return lastObserved;
    },
    isWorking: (thread: WorkingThreadInput & ThreadKeyInput) =>
      states.get(keyOf(thread))?.working ?? isThreadWorking(thread),
  };
}
