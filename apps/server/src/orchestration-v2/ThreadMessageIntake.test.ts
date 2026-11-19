// oxlint-disable effecttsgo/node-builtin-import -- seeds and reads attachment files synchronously to assert what intake stored
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { userShellCommandItemId } from "@t3tools/shared/shellCommand";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const baseRuntime = ProviderReplayHarness.layerWithRegistry(
  { name: "thread-message-intake" },
  ProviderAdapterRegistry.layerFromAdapters([]),
  { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
);

function makeIntakeRuntime(captured: Array<OrchestrationV2ServerCommand>) {
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          captured.push(command);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Stop after intake",
            }),
          );
        },
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  return Layer.merge(baseRuntime, decoratedThreads);
}

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-answer");
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:answer:thread", makeThread(threadId, now), now)],
      });
      yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-1"),
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        answers: { q: ["Selected option"] },
        attachmentsByQuestionId: {
          q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-ambiguous");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:ambiguous:thread", makeThread(threadId, now), now)],
      });
      return yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-ambiguous"),
        threadId,
        requestId: RuntimeRequestId.make("request-ambiguous"),
        answers: { q: ["one"] },
        attachmentsByQuestionId: {
          q: [
            {
              type: "image",
              id: pendingId,
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const threadId = ThreadId.make("thread-guest");
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const guestThread = makeThread(threadId, now, {
      guestShare: {
        id: GuestShareId.make("share:guest-files"),
        host: "guest.example.test",
        createdAt: nowIso,
        expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
        guestName: "Guest",
        messages: [
          {
            id: guestMessageId,
            text: "",
            status: "pending",
            submittedAt: nowIso,
            attachments: [guestFile],
          },
        ],
      },
    });

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:guest:thread", guestThread, now)],
      });
      const send = dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("send-guest-message"),
        threadId,
        messageId: MessageId.make("message-guest"),
        guestMessageId,
        text: "",
        attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.flip);

      yield* send;
      expect(captured).toMatchObject([{ type: "message.dispatch", attachments: [guestFile] }]);

      yield* sink.write({
        events: [
          {
            id: EventId.make("intake:guest:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...guestThread, deletedAt: now },
          },
        ],
      });
      expect((yield* send)._tag).toBe("AttachmentClaimError");
      expect(captured).toHaveLength(1);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const attachedRunId = RunId.make("attached");
      const bareRunId = RunId.make("bare");
      const attachedMessageId = MessageId.make("attached");
      const bareMessageId = MessageId.make("bare");
      const thread = makeThread(threadId, now);
      yield* sink.write({
        events: [
          threadCreatedEvent("intake:logout:thread", thread, now),
          messageUpdatedEvent(
            "intake:logout:msg:attached",
            makeMessage(threadId, attachedMessageId, now, {
              runId: attachedRunId,
              role: "user",
              text: "first",
              attachments: [image],
            }),
            now,
          ),
          messageUpdatedEvent(
            "intake:logout:msg:bare",
            makeMessage(threadId, bareMessageId, now, {
              runId: bareRunId,
              role: "user",
              text: "second",
              attachments: [],
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:attached",
            "run.created",
            makeRun(threadId, attachedRunId, now, {
              ordinal: 1,
              userMessageId: attachedMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:bare",
            "run.created",
            makeRun(threadId, bareRunId, now, {
              ordinal: 2,
              userMessageId: bareMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
        ],
      });
      // Record an accepted command receipt for a run that already left the queue.
      yield* sink.commitCommand({
        commandId: CommandId.make("edit-replayed-false"),
        commandType: "queued-run.edit",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:logout:replayed-receipt"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });

      // The edit omits `attachments`, as an older client's does, so the queued ones stay.
      const edit = (run: string, managesProviders: boolean) =>
        dispatchCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make(`edit-${run}-${managesProviders}`),
            threadId,
            runId: RunId.make(run),
            text: " /LOGOUT ",
          },
          { managesProviders },
        ).pipe(Effect.flip);

      expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
      expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
      expect(captured).toEqual([]);
      yield* edit("attached", false);
      yield* edit("bare", true);
      // A retry of an accepted edit reaches its receipt after its run left the queue.
      yield* edit("replayed", false);
      // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
      expect(captured).toMatchObject([
        { runId: "attached", attachments: [image] },
        { runId: "bare" },
        { runId: "replayed" },
      ]);
      expect(captured[1]).not.toHaveProperty("attachments");
      expect(captured[2]).not.toHaveProperty("attachments");
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "a retried attachment send reports the original rejection, not a request id conflict",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread-rejected-send"), now);
      const commandId = CommandId.make("send-rejected");
      const result = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("intake:rejected-send:thread", thread, now)],
        });
        // The first attempt was refused by dispatch: a rejected receipt, no message and no run.
        yield* sink.commitRejectedCommand({
          commandId,
          threadId: thread.id,
          commandType: "message.dispatch",
          rejectedAt: now,
          error: "The original reason.",
        });
        const send = yield* ThreadMessageIntake.makeAttachmentSender;
        return yield* send({
          retryable: true,
          projectId: thread.projectId,
          threadId: thread.id,
          commandId,
          messageId: MessageId.make("message-rejected-send"),
          text: "",
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "mcp",
        }).pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-rejected-send" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );

      expect(result._tag).not.toBe("AttachmentSendConflictError");
      expect(result.message).toContain("The original reason.");
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a cancelled replay keeps the accepted attachment and drops only its own copy", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-replay");
    const messageId = MessageId.make("replayed");
    const commandId = CommandId.make("dispatch-replay");
    const id = ChatAttachmentId.make(createPendingAttachmentId());
    const upload = {
      type: "image" as const,
      id,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const stored = { ...upload, id: ChatAttachmentId.make(createAttachmentId(threadId)!) };
    const storedPath = NodePath.join(config.attachmentsDir, `${stored.id}.png`);
    NodeFS.writeFileSync(storedPath, new Uint8Array([1, 2, 3]));
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("replay:thread", makeThread(threadId, now), now)],
      });
      const command: OrchestrationV2Command = {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text: "photo",
        attachments: [upload],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      };
      // Pause after the retry claimed its own copy, then commit the original.
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const claimed = yield* Deferred.make<void>();
      const retry = yield* dispatchCommand(command).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, {
          ...threads,
          dispatch: () => Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Effect.never)),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(claimed);
      yield* sink.commitCommand({
        commandId,
        commandType: "message.dispatch",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          messageUpdatedEvent(
            "replay:message",
            makeMessage(threadId, messageId, now, {
              role: "user",
              text: "photo",
              attachments: [stored],
            }),
            now,
          ),
        ],
      });
      yield* Fiber.interrupt(retry);
    }).pipe(Effect.provide(makeIntakeRuntime([])));
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.startsWith("thread-replay-")),
    ).toEqual([NodePath.basename(storedPath)]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect.each(["edit", "send", "refused send", "stored edit"] as const)(
  "an interrupted %s leaves only attachment copies a message uses",
  (kind) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-cut-off");
      const commandId = CommandId.make("cut-off");
      const id = ChatAttachmentId.make(createPendingAttachmentId());
      const upload = {
        type: "image" as const,
        id,
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${id}.png`),
        new Uint8Array([1, 2, 3]),
      );
      const copies = () =>
        NodeFS.readdirSync(config.attachmentsDir).filter((file) =>
          file.startsWith("thread-cut-off-"),
        );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("cut-off:thread", makeThread(threadId, now), now)],
        });
        if (kind === "stored edit") {
          const run = makeRun(threadId, RunId.make("run-cut-off"), now, { status: "queued" });
          yield* sink.write({
            events: [
              runEvent("cut-off:run", "run.created", run),
              messageUpdatedEvent(
                "cut-off:message",
                makeMessage(threadId, run.userMessageId, now, { role: "user", runId: run.id }),
                now,
              ),
            ],
          });
        }
        if (kind === "refused send") {
          yield* sink.commitRejectedCommand({
            commandId,
            threadId,
            commandType: "message.dispatch",
            rejectedAt: now,
            error: "The original reason.",
          });
        }
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const claimed = yield* Deferred.make<void>();
        const request = yield* dispatchCommand(
          kind === "edit" || kind === "stored edit"
            ? {
                type: "queued-run.edit",
                commandId,
                threadId,
                runId: RunId.make("run-cut-off"),
                text: "photo",
                attachments: [upload],
              }
            : {
                type: "message.dispatch",
                commandId,
                threadId,
                messageId: MessageId.make("message-cut-off"),
                text: "photo",
                attachments: [upload],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "user",
                creationSource: "web",
              },
        ).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, {
            ...threads,
            // Waits like a dispatch behind the thread lock, or loses the result of a stored edit.
            dispatch: (command) =>
              (kind === "stored edit" ? threads.dispatch(command) : Effect.void).pipe(
                Effect.andThen(Deferred.succeed(claimed, undefined)),
                Effect.andThen(Effect.never),
              ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(claimed);
        expect(copies()).toHaveLength(1);
        yield* Fiber.interrupt(request);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-cut-off" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );
      expect(copies()).toHaveLength(kind === "stored edit" ? 1 : 0);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("replays an accepted queued-run.edit receipt even after its pending upload expires", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread-edit-replay"), now);
    const commandId = CommandId.make("edit-replay-pending");
    const pendingUpload = {
      type: "image" as const,
      id: ChatAttachmentId.make(createPendingAttachmentId()!),
      name: "expired.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const { replayed, missing } = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:edit-replay:thread", thread, now)],
      });
      yield* sink.commitCommand({
        commandId,
        commandType: "queued-run.edit",
        threadId: thread.id,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:edit-replay:event"),
            type: "thread.metadata-updated",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const edit = (id: CommandId) =>
        dispatchCommand({
          type: "queued-run.edit",
          commandId: id,
          threadId: thread.id,
          runId: RunId.make("queued-edit-replay"),
          text: "edited",
          attachments: [pendingUpload],
        });
      return {
        replayed: yield* edit(commandId),
        missing: yield* edit(CommandId.make("edit-missing-pending")).pipe(Effect.flip),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-message-intake-edit-replay" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    );

    expect(replayed.replayed).toBe(true);
    expect(replayed.storedEvents.map((entry) => entry.event.id)).toEqual([
      EventId.make("intake:edit-replay:event"),
    ]);
    expect(missing._tag).toBe("AttachmentClaimError");
  }).pipe(Effect.provide(layerIntakeTest)),
);

const layerAcceptingDispatch = (
  captured: OrchestrationV2ServerCommand[],
  receipts: ReadonlySet<string> = new Set(),
  ranCommands: ReadonlyArray<OrchestrationV2TurnItem> = [],
) =>
  Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        hasReceipt: (commandId) => Effect.succeed(receipts.has(commandId)),
        getTurnItem: ({ itemId }) =>
          Effect.succeed({ item: ranCommands.find((item) => item.id === itemId) ?? null }),
        dispatch: (command) => {
          captured.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      });
    }),
  ).pipe(Layer.provide(baseRuntime));

const layerRecordingLaunch = (launched: ThreadLaunchService.ThreadLaunchInput[]) =>
  Layer.effect(
    ThreadLaunchService.ThreadLaunchService,
    Effect.gen(function* () {
      const launches = yield* ThreadLaunchService.ThreadLaunchService;
      return ThreadLaunchService.ThreadLaunchService.of({
        ...launches,
        launch: (input) => {
          launched.push(input);
          return Effect.die("launch result is not read here");
        },
      });
    }),
  ).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "intake-launch" })));

const shellSend = (id: string, shellCommand = true): OrchestrationV2Command => ({
  type: "message.dispatch",
  commandId: CommandId.make(`shell-${id}`),
  threadId: ThreadId.make("thread-shell"),
  messageId: MessageId.make(`message-${id}`),
  text: "npm test",
  shellCommand,
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
});

const shellsOn = ServerSettings.layerTest({ enableShellCommands: true });

it.effect("refuses new shell commands while the environment has them turned off", () =>
  Effect.gen(function* () {
    const captured: OrchestrationV2ServerCommand[] = [];
    const refused = yield* dispatchCommand(shellSend("off")).pipe(
      Effect.provide(layerAcceptingDispatch(captured)),
      Effect.flip,
    );
    expect(refused._tag).toBe("ShellCommandsDisabledError");
    expect(refused.message).toContain("Turn on Shell commands in Settings");
    const editRefused = yield* dispatchCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("edit-shell"),
      threadId: ThreadId.make("thread-shell"),
      runId: RunId.make("run-queued"),
      text: "npm run lint",
      shellCommand: true,
    }).pipe(Effect.provide(layerAcceptingDispatch(captured)), Effect.flip);
    expect(editRefused._tag).toBe("ShellCommandsDisabledError");
    expect(captured).toHaveLength(0);

    // A plain message, and a stop for a command already running, are not shell sends.
    yield* dispatchCommand(shellSend("plain", false)).pipe(
      Effect.provide(layerAcceptingDispatch(captured)),
    );
    yield* dispatchCommand({
      type: "user-shell-command.stop",
      commandId: CommandId.make("stop-shell"),
      threadId: ThreadId.make("thread-shell"),
      turnItemId: TurnItemId.make("turn-item:user-shell:message-running"),
    }).pipe(Effect.provide(layerAcceptingDispatch(captured)));
    expect(captured.map((command) => command.type)).toEqual([
      "message.dispatch",
      "user-shell-command.stop",
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("accepts shell commands once the environment turns them on", () =>
  Effect.gen(function* () {
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand(shellSend("on")).pipe(
      Effect.provide(Layer.mergeAll(layerAcceptingDispatch(captured), shellsOn)),
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ type: "message.dispatch", shellCommand: true });
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("replays an accepted shell command after the setting is turned off", () =>
  Effect.gen(function* () {
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand(shellSend("retry")).pipe(
      Effect.provide(layerAcceptingDispatch(captured, new Set(["shell-retry"]))),
    );
    expect(captured).toHaveLength(1);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("refuses a client resend of a command that already ran", () =>
  Effect.gen(function* () {
    const captured: OrchestrationV2ServerCommand[] = [];
    const now = DateTime.makeUnsafe("2026-09-13T00:00:00.000Z");
    const ran: OrchestrationV2TurnItem = {
      id: userShellCommandItemId(MessageId.make("message-ran")),
      threadId: ThreadId.make("thread-shell"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "command_execution",
      input: "npm test",
      userShellMessageId: MessageId.make("message-ran"),
    };
    const refused = yield* dispatchCommand(shellSend("ran")).pipe(
      Effect.provide(Layer.mergeAll(layerAcceptingDispatch(captured, new Set(), [ran]), shellsOn)),
      Effect.flip,
    );
    expect(refused._tag).toBe("OrchestratorDispatchError");
    expect(captured).toHaveLength(0);
    // A retry of the send that ran it replays its receipt.
    yield* dispatchCommand(shellSend("ran")).pipe(
      Effect.provide(
        Layer.mergeAll(layerAcceptingDispatch(captured, new Set(["shell-ran"]), [ran]), shellsOn),
      ),
    );
    expect(captured).toHaveLength(1);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("refuses to launch a thread with a shell command while they are off", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunchService.ThreadLaunchInput[] = [];
    const layerLaunch = Layer.mergeAll(layerAcceptingDispatch([]), layerRecordingLaunch(launched));
    const input: ThreadLaunchService.ThreadLaunchInput = {
      commandId: CommandId.make("launch-shell"),
      projectId: ProjectId.make("project-shell"),
      title: "npm test",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { text: "npm test", shellCommand: true, attachments: [] },
      createdBy: "user",
      creationSource: "web",
    };
    const refused = yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provide(layerLaunch),
      Effect.flip,
    );
    expect(refused._tag).toBe("ShellCommandsDisabledError");
    expect(launched).toHaveLength(0);

    yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provide(Layer.mergeAll(layerLaunch, shellsOn)),
      Effect.exit,
    );
    expect(launched).toHaveLength(1);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a launch retry passes the setting only once its shell command was accepted", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunchService.ThreadLaunchInput[] = [];
    const layerLaunch = (receipts: ReadonlySet<string>) =>
      Layer.mergeAll(layerAcceptingDispatch([], receipts), layerRecordingLaunch(launched));
    const input: ThreadLaunchService.ThreadLaunchInput = {
      commandId: CommandId.make("launch-retry"),
      projectId: ProjectId.make("project-shell"),
      title: "npm test",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { text: "npm test", shellCommand: true, attachments: [] },
      createdBy: "user",
      creationSource: "web",
    };
    // The thread was created, but its command never was.
    const refused = yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provide(layerLaunch(new Set(["launch-retry"]))),
      Effect.flip,
    );
    expect(refused._tag).toBe("ShellCommandsDisabledError");
    expect(launched).toHaveLength(0);

    yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provide(layerLaunch(new Set(["launch-retry", "launch-retry:initial-message"]))),
      Effect.exit,
    );
    expect(launched).toHaveLength(1);
  }).pipe(Effect.provide(layerIntakeTest)),
);
