import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isDelegatedAppThread, type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { CommandId, MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// A dropped connection or an unanswered API usually clears within minutes. Spaced tries outlast
// a short outage; a provider that stays down still fails the thread after the last one.
const RESUME_DELAYS = [Duration.minutes(2), Duration.minutes(8), Duration.minutes(30)];
const MIN_HOLD_MS = 30_000;
const MAX_HOLD_MS = 10 * 60_000;
// Every resume re-reads a long context, so resumes to one provider go out one at a time.
const STAGGER_MS = 30_000;
const GIVE_UP_MS = 6 * 60 * 60_000;
const MESSAGE_PREFIX = "message:network-resume:";

const RESUME_PROMPT =
  "Continue where you left off. Your last turn failed on a network error between T3 Code and the model's API, so it stopped partway. Before you repeat an action that changes state, check whether it already took effect.";

/** Whether a provider's API answers at all: any HTTP response counts, only a network failure does not. */
export class ProviderReachability extends Context.Service<
  ProviderReachability,
  { readonly check: (instanceId: ProviderInstanceId) => Effect.Effect<boolean> }
>()("t3/orchestration-v2/NetworkFailureResumeWorker/ProviderReachability") {}

// The origin the provider's CLI sends turns to. An origin we don't know is not checked.
function apiOrigin({ driver, auth }: ServerProvider) {
  if (auth.endpoint !== undefined) return auth.endpoint;
  if (driver === "claudeAgent" && auth.type !== "vertex" && auth.type !== "bedrock")
    return "https://api.anthropic.com";
  if (driver === "codex")
    return auth.type === "apiKey" ? "https://api.openai.com" : "https://chatgpt.com";
}

export const reachabilityLayer = Layer.effect(
  ProviderReachability,
  Effect.gen(function* () {
    const http = yield* Effect.serviceOption(HttpClient.HttpClient);
    const providers = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    return ProviderReachability.of({
      check: Effect.fn("ProviderReachability.check")(function* (instanceId) {
        if (Option.isNone(http) || Option.isNone(providers)) return true;
        const provider = (yield* providers.value.getProviders).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        const origin = provider === undefined ? undefined : apiOrigin(provider);
        if (origin === undefined) return true;
        return yield* http.value.execute(HttpClientRequest.head(origin)).pipe(
          Effect.timeout(Duration.seconds(5)),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }),
    });
  }),
);

interface Pending {
  readonly run: OrchestrationV2Run;
  readonly dueAt: number;
}

interface Gate {
  /** The earliest next check or resume, at least a stagger after the last resume. */
  nextAt: number;
  /** The end of the hold failures and failed checks set; the spacing between resumes isn't one. */
  holdUntil: number;
  holdMs: number;
  /** A check failed; the next good one only confirms the provider is back. */
  down: boolean;
}

const failedAt = (run: OrchestrationV2Run) =>
  DateTime.toEpochMillis(run.completedAt ?? run.requestedAt);

/**
 * Resumes a thread whose turn failed on a network error, once its provider answers again.
 * Delegated children are left to the parent that already heard about the failure, and nothing
 * resumes while the user has to act.
 */
const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  // Read before forking, so a failure written while the stream starts is not missed.
  const from = yield* (yield* EventSink.EventSinkV2).latestSequence().pipe(Effect.option);
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const reachability = yield* ProviderReachability;
  const seen = new Set<RunId>();
  const pending = new Map<RunId, Pending>();
  const gates = new Map<ProviderInstanceId, Gate>();
  const wake = yield* Queue.sliding<void>(1);

  // Each failure or failed check holds a provider's resumes a little longer, so a burst of
  // failures reads as an outage instead of a reason to wake every thread at once.
  const gateFor = (instanceId: ProviderInstanceId) => {
    const gate = gates.get(instanceId) ?? { nextAt: 0, holdUntil: 0, holdMs: 0, down: false };
    gates.set(instanceId, gate);
    return gate;
  };
  const hold = (instanceId: ProviderInstanceId, now: number, down: boolean) => {
    const gate = gateFor(instanceId);
    // A failure after the last hold ran out starts over; a burst or repeated failed checks grow it.
    if (gate.holdUntil <= now && !gate.down) gate.holdMs = 0;
    gate.holdMs = Math.min(MAX_HOLD_MS, Math.max(MIN_HOLD_MS, gate.holdMs * 2));
    gate.holdUntil = Math.max(gate.holdUntil, now + gate.holdMs);
    gate.nextAt = Math.max(gate.nextAt, gate.holdUntil);
    gate.down ||= down;
    return gate;
  };

  const getRun = (threadId: ThreadId, runId: RunId) =>
    threads
      .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
      .pipe(Effect.map(({ runs }) => runs.find((run) => run.id === runId)));

  /** Resumes in a row that led to this run, so a provider that stays down ends the chain. */
  const resumesBefore = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    let count = 0;
    let current: OrchestrationV2Run | undefined = run;
    while (current?.userMessageId.startsWith(MESSAGE_PREFIX) && count < RESUME_DELAYS.length) {
      count += 1;
      current = yield* getRun(
        run.threadId,
        RunId.make(current.userMessageId.slice(MESSAGE_PREFIX.length)),
      );
    }
    return count;
  });

  const resumable = Effect.fnUntraced(function* (failed: OrchestrationV2Run) {
    const shell = yield* threads.getThreadShell(failed.threadId);
    const preferences = yield* settings.getSettings;
    return (
      shell !== null &&
      shell.deletedAt === null &&
      shell.archivedAt === null &&
      shell.settledOverride !== "settled" &&
      (shell.snoozedUntil == null ||
        !DateTime.isGreaterThan(shell.snoozedUntil, yield* DateTime.now)) &&
      shell.pendingRuntimeRequest === null &&
      !isDelegatedAppThread(shell) &&
      // Anything newer, from the user or anyone else, takes over from the failed turn.
      shell.latestRunId === failed.id &&
      shell.status === "failed" &&
      shell.lastErrorClass === "transport_error" &&
      shell.providerInstanceId === failed.providerInstanceId &&
      resolveProjectSettings(preferences, shell.projectId).settings.continueThreadsAfterServerUpdate
    );
  });

  const arm = Effect.fn("NetworkFailureResumeWorker.arm")(function* (failed: OrchestrationV2Run) {
    const shell = yield* threads.getThreadShell(failed.threadId);
    if (shell?.latestRunId !== failed.id || shell.lastErrorClass !== "transport_error") return;
    const delay = RESUME_DELAYS[yield* resumesBefore(failed)];
    hold(failed.providerInstanceId, failedAt(failed), false);
    if (delay !== undefined)
      pending.set(failed.id, { run: failed, dueAt: failedAt(failed) + Duration.toMillis(delay) });
    yield* Queue.offer(wake, undefined);
  });

  const resume = (failed: OrchestrationV2Run) =>
    threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:network-resume:${failed.id}`),
      threadId: failed.threadId,
      messageId: MessageId.make(`${MESSAGE_PREFIX}${failed.id}`),
      text: RESUME_PROMPT,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: "T3 Code resumed this turn after a network error",
        detail: RESUME_PROMPT,
      },
      attachments: [],
      modelSelection: failed.modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });

  const release = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    let wakeAt = Infinity;
    const due = new Map<ProviderInstanceId, Array<Pending>>();
    for (const entry of pending.values()) {
      if (now - failedAt(entry.run) > GIVE_UP_MS) pending.delete(entry.run.id);
      else if (entry.dueAt > now) wakeAt = Math.min(wakeAt, entry.dueAt);
      else {
        const list = due.get(entry.run.providerInstanceId) ?? [];
        list.push(entry);
        due.set(entry.run.providerInstanceId, list);
      }
    }
    for (const instanceId of gates.keys())
      if (!pending.values().some((entry) => entry.run.providerInstanceId === instanceId))
        gates.delete(instanceId);
    for (const [instanceId, entries] of due) {
      const gate = gateFor(instanceId);
      if (gate.nextAt > now) {
        wakeAt = Math.min(wakeAt, gate.nextAt);
        continue;
      }
      let next: Pending | undefined;
      for (const entry of entries.toSorted((a, b) => a.dueAt - b.dueAt)) {
        if (yield* resumable(entry.run)) {
          next = entry;
          break;
        }
        pending.delete(entry.run.id);
      }
      if (next === undefined) continue;
      if (!(yield* reachability.check(instanceId))) {
        wakeAt = Math.min(wakeAt, hold(instanceId, now, true).nextAt);
        continue;
      }
      gate.nextAt = now + STAGGER_MS;
      wakeAt = Math.min(wakeAt, gate.nextAt);
      // One answer after an outage can be a flicker; the next check, a stagger later, confirms it.
      if (gate.down) {
        gate.down = false;
        continue;
      }
      pending.delete(next.run.id);
      yield* resume(next.run);
    }
    if (wakeAt === Infinity) yield* Queue.take(wake);
    else yield* Queue.take(wake).pipe(Effect.timeoutOption(Math.max(1, wakeAt - now)));
  });

  yield* forkParked(
    release.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.network-resume.release-failed", { cause }).pipe(
          Effect.andThen(Effect.sleep(Duration.millis(STAGGER_MS))),
        ),
      ),
      Effect.forever,
    ),
  );
  yield* forkParked(
    Stream.runForEach(
      Option.match(from, {
        onNone: () => orchestrator.streamDomainEvents,
        onSome: orchestrator.streamDomainEventsFrom,
      }),
      (event) => {
        if (event.type !== "run.updated" || event.payload.status !== "failed") return Effect.void;
        if (seen.has(event.payload.id)) return Effect.void;
        seen.add(event.payload.id);
        return arm(event.payload).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.network-resume.failed", {
              threadId: event.payload.threadId,
              runId: event.payload.id,
              cause,
            }),
          ),
          forkParked,
        );
      },
    ),
  );
});

export const layer = Layer.effectDiscard(make);
