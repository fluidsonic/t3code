import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { MessageId, NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import {
  makeNode,
  makeRun,
  makeThread,
  nodeUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as NetworkFailureResumeWorker from "./NetworkFailureResumeWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const resumeOf = (runId: string) => `message:network-resume:${runId}`;

/** Runs `body` with the worker started; dispatches and reachability checks land in queues. */
const withWorker = <A, E>(
  reachable: { current: boolean },
  body: (harness: {
    readonly fail: (threadId: ThreadId, runId: string, after?: string) => Effect.Effect<void>;
    readonly thread: (threadId: ThreadId, subagentOf?: ThreadId) => Effect.Effect<void>;
    readonly dispatched: Queue.Queue<string>;
    /** Milliseconds since the test began at each reachability check. */
    readonly checks: Queue.Queue<number>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const settings = { continueThreadsAfterServerUpdate: true };
    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "network-failure-resume" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const dispatched = yield* Queue.unbounded<string>();
    const checks = yield* Queue.unbounded<number>();
    const startedAt = yield* Clock.currentTimeMillis;
    const capturingThreads = Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        return ThreadManagement.ThreadManagementService.of({
          ...threads,
          dispatch: (command: OrchestrationV2ServerCommand) =>
            Queue.offer(
              dispatched,
              command.type === "message.dispatch" ? command.messageId : command.type,
            ).pipe(Effect.as({} as never)),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));
    const reachability = Layer.succeed(NetworkFailureResumeWorker.ProviderReachability, {
      check: () =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => Queue.offer(checks, now - startedAt)),
          Effect.as(reachable.current),
        ),
    });

    return yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      let ordinal = 0;
      const fail = Effect.fnUntraced(function* (threadId: ThreadId, id: string, after?: string) {
        const now = yield* DateTime.now;
        const runId = RunId.make(id);
        const rootNodeId = NodeId.make(`node:${runId}`);
        const run = makeRun(threadId, runId, now, {
          ordinal: ++ordinal,
          status: "failed",
          rootNodeId,
          completedAt: now,
          ...(after === undefined ? {} : { userMessageId: MessageId.make(resumeOf(after)) }),
        });
        yield* sink.write({
          events: [
            runEvent(`event:${runId}:created`, "run.created", { ...run, status: "running" }),
            nodeUpdatedEvent(
              `event:${runId}:node`,
              makeNode(threadId, rootNodeId, now, { runId, status: "failed" }),
            ),
            turnItemUpdatedEvent(`event:${runId}:error`, {
              id: TurnItemId.make(`item:${runId}:error`),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "error",
              failure: {
                class: "transport_error",
                code: "claude_request_unanswered",
                message: "Claude sent nothing for 10 minutes.",
                retryable: false,
              },
            }),
            runEvent(`event:${runId}:failed`, "run.updated", run),
          ],
        });
      }, Effect.orDie);
      const thread = Effect.fnUntraced(function* (threadId: ThreadId, subagentOf?: ThreadId) {
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreatedEvent(
              `event:${threadId}`,
              makeThread(
                threadId,
                now,
                subagentOf === undefined
                  ? {}
                  : {
                      lineage: {
                        parentThreadId: subagentOf,
                        relationshipToParent: "subagent",
                        rootThreadId: subagentOf,
                      },
                    },
              ),
            ),
          ],
        });
      }, Effect.orDie);
      yield* Layer.build(NetworkFailureResumeWorker.layer);
      return yield* body({ fail, thread, dispatched, checks });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          baseRuntime,
          capturingThreads,
          reachability,
          ServerSettings.layerTest(settings),
        ),
      ),
    );
  });

it.effect(
  "a thread whose turn failed on a network error resumes, at most three times in a row",
  () =>
    withWorker({ current: true }, ({ fail, thread, dispatched }) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:network-failure");
        const child = ThreadId.make("thread:network-failure-child");
        const later = ThreadId.make("thread:network-failure-later");
        yield* thread(threadId);
        yield* thread(later);
        yield* thread(child, threadId);

        // A delegated child's parent already heard about the failure, so it is left alone.
        yield* fail(child, "run:child");
        yield* fail(threadId, "run:1");
        yield* TestClock.adjust("2 minutes");
        assert.equal(yield* Queue.take(dispatched), resumeOf("run:1"));

        // Each resume that fails the same way waits longer.
        for (const [run, previous, wait] of [
          ["run:2", "run:1", "8 minutes"],
          ["run:3", "run:2", "30 minutes"],
        ] as const) {
          yield* fail(threadId, run, previous);
          yield* TestClock.adjust(wait);
          assert.equal(yield* Queue.take(dispatched), resumeOf(run));
        }

        // The fourth failure in a row stays failed; another thread still resumes after it.
        yield* fail(threadId, "run:4", "run:3");
        yield* fail(later, "run:later");
        yield* TestClock.adjust("2 minutes");
        assert.equal(yield* Queue.take(dispatched), resumeOf("run:later"));
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }),
    ),
);

it.effect("a resume waits until its provider answers again, and confirms it once more", () => {
  const reachable = { current: false };
  return withWorker(reachable, ({ fail, thread, dispatched, checks }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:offline");
      yield* thread(threadId);
      yield* fail(threadId, "run:offline");

      // While the provider doesn't answer, no attempt is spent and checks space out.
      yield* TestClock.adjust("2 minutes");
      assert.equal(yield* Queue.take(checks), 120_000);
      assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* Queue.take(checks), 150_000);
      assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));

      // Once it answers, a second check a stagger later confirms it before the resume goes out.
      reachable.current = true;
      yield* TestClock.adjust("1 minute");
      assert.equal(yield* Queue.take(checks), 210_000);
      assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* Queue.take(checks), 240_000);
      assert.equal(yield* Queue.take(dispatched), resumeOf("run:offline"));
    }),
  );
});

it.effect("a burst of network failures holds resumes, then sends them one at a time", () =>
  withWorker({ current: true }, ({ fail, thread, dispatched, checks }) =>
    Effect.gen(function* () {
      const ids = ["a", "b", "c"].map((name) => ThreadId.make(`thread:burst-${name}`));
      for (const threadId of ids) yield* thread(threadId);
      for (const [index, threadId] of ids.entries()) {
        if (index > 0) yield* TestClock.adjust("20 seconds");
        yield* fail(threadId, `run:burst-${index}`);
      }

      // Three failures in 40 seconds hold the provider 2 minutes past the last one, beyond
      // the first resume's own 2-minute delay; then one resume goes out every 30 seconds.
      yield* TestClock.adjust("80 seconds");
      yield* TestClock.adjust("40 seconds");
      assert.equal(yield* Queue.take(checks), 160_000);
      assert.equal(yield* Queue.take(dispatched), resumeOf("run:burst-0"));
      assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      for (const [index, at] of [
        [1, 190_000],
        [2, 220_000],
      ] as const) {
        yield* TestClock.adjust("30 seconds");
        assert.equal(yield* Queue.take(checks), at);
        assert.equal(yield* Queue.take(dispatched), resumeOf(`run:burst-${index}`));
      }
    }),
  ),
);
