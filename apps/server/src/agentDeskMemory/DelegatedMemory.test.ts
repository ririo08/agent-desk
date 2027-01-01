import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { MemoryHooks } from "./MemoryManager.ts";
import { it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import { describe, expect } from "vite-plus/test";
import {
  makeThread,
  makeRun,
  makeMessage,
  TEST_PROVIDER_INSTANCE_ID,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { lookupMemoryOrigin, planMemoryTurn, readMemoryReports } from "./DelegatedMemory.ts";

const testLayer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(SqlitePersistence.layerMemory),
);

describe("Agent Desk delegated memory", () => {
  it.effect(
    "resolves the actual delegation and completion lineage without sharing private thread notes or writing from children",
    () =>
      Effect.gen(function* () {
        const records = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const parentId = ThreadId.make("memory-parent");
        const childId = ThreadId.make("memory-child");
        const parent = makeThread(parentId, now);
        const run = makeRun(parentId, RunId.make("memory-run"), now);
        const user = makeMessage(parentId, run.userMessageId, now, {
          role: "user",
          text: "Inspect the project's build.",
        });
        const taskId = NodeId.make("memory-task");
        const child = makeThread(childId, now, {
          projectId: parent.projectId,
          createdBy: "agent",
          creationSource: "mcp",
          lineage: {
            parentThreadId: parentId,
            relationshipToParent: "subagent",
            rootThreadId: parentId,
          },
          forkedFrom: { type: "node", nodeId: taskId },
        });
        const task: OrchestrationV2Subagent = {
          id: taskId,
          threadId: parentId,
          runId: run.id,
          parentNodeId: NodeId.make("memory-node"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
          providerThreadId: null,
          childThreadId: childId,
          nativeTaskRef: null,
          prompt: "Inspect the build.",
          title: null,
          model: null,
          status: "completed",
          result: "The project uses Bun.",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: run.id },
        };
        const childMessage = makeMessage(childId, MessageId.make("memory-child-message"), now, {
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parentId,
          text: "Inspect Bun.",
        });
        for (const thread of [parent, child])
          yield* records.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          });
        yield* records.apply({
          type: "run.created",
          id: EventId.make("run-created"),
          threadId: parentId,
          runId: run.id,
          occurredAt: now,
          payload: run,
        });
        yield* records.apply({
          type: "message.updated",
          id: EventId.make("message-created"),
          threadId: parentId,
          runId: run.id,
          occurredAt: now,
          payload: user,
        });
        yield* records.apply({
          type: "subagent.updated",
          id: EventId.make("task-created"),
          threadId: parentId,
          runId: run.id,
          nodeId: taskId,
          occurredAt: now,
          payload: task,
        });

        expect(yield* planMemoryTurn(records, parent, user, false)).toMatchObject({
          recall: "all",
          store: "user",
        });
        expect(yield* planMemoryTurn(records, child, childMessage, false)).toMatchObject({
          recall: "shared",
          store: "none",
        });
        expect(yield* planMemoryTurn(records, child, childMessage, true)).toMatchObject({
          recall: "none",
          store: "none",
        });
        expect(
          yield* planMemoryTurn(
            records,
            { ...child, projectId: ProjectId.make("other") },
            childMessage,
            false,
          ),
        ).toMatchObject({ recall: "none", store: "none" });
        expect(
          yield* planMemoryTurn(
            records,
            { ...child, creationSource: "provider" },
            childMessage,
            false,
          ),
        ).toMatchObject({ recall: "none", store: "none" });
        expect(
          yield* planMemoryTurn(
            records,
            child,
            { ...childMessage, scheduledTaskId: ScheduledTaskId.make("scheduled") },
            false,
          ),
        ).toMatchObject({ recall: "none", store: "none" });
        expect(yield* readMemoryReports(records, parent, run.id, user)).toEqual([
          "The project uses Bun.",
        ]);
        const completion = makeMessage(parentId, MessageId.make("memory-completion"), now, {
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          text: "Task is done.",
          delegatedCompletion: { parentRunId: run.id, generation: 1, taskIds: [taskId] },
        });
        expect(yield* planMemoryTurn(records, parent, completion, false)).toEqual({
          recall: "none",
          store: "completion",
          sourceText: user.text,
        });
        const wakeRunId = RunId.make("memory-wake");
        expect(yield* readMemoryReports(records, parent, wakeRunId, completion)).toEqual([]);
        yield* records.apply({
          type: "subagent.updated",
          id: EventId.make("task-claimed"),
          threadId: parentId,
          runId: run.id,
          nodeId: taskId,
          occurredAt: now,
          payload: { ...task, completionDelivery: { state: "claimed", observedByRunId: null } },
        });
        expect(yield* readMemoryReports(records, parent, wakeRunId, completion)).toEqual([
          "The project uses Bun.",
        ]);

        yield* records.apply({
          type: "message.updated",
          id: EventId.make("message-scheduled"),
          threadId: parentId,
          runId: run.id,
          occurredAt: now,
          payload: { ...user, scheduledTaskId: ScheduledTaskId.make("scheduled") },
        });
        expect(yield* planMemoryTurn(records, child, childMessage, false)).toMatchObject({
          recall: "none",
          store: "none",
        });
        expect(yield* planMemoryTurn(records, parent, completion, false)).toMatchObject({
          recall: "none",
          store: "none",
        });
      }).pipe(Effect.provide(testLayer)),
  );
});

it.effect("serves a scoped, read-only MCP memory lookup to an authenticated agent session", () => {
  const recalls: Array<{ projectId: string; sharedOnly?: boolean }> = [];
  const base = makeMcpTestBaseLayer({ name: "agent-desk-memory-mcp" });
  const memory = Layer.succeed(MemoryHooks, {
    captureAssistant: () => Effect.succeed(false),
    store: () => Effect.die("MCP must not write memory"),
    recall: (turn) =>
      Effect.sync(() => {
        recalls.push(turn);
        return ["Use Bun.", "API token: never expose this."];
      }),
  });
  const serverLayer = McpHttpServer.layerMemoryToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(memory),
    Layer.provideMerge(base),
  );
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("memory-mcp-thread"), now);
    const run = makeRun(thread.id, RunId.make("memory-mcp-run"), now, { status: "running" });
    const message = makeMessage(thread.id, run.userMessageId, now, {
      role: "user",
      runId: run.id,
      text: "Inspect the build.",
    });
    yield* sink.write({
      events: [
        {
          type: "thread.created",
          id: EventId.make("memory-mcp-thread-created"),
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        },
        {
          type: "run.created",
          id: EventId.make("memory-mcp-run-created"),
          threadId: thread.id,
          runId: run.id,
          occurredAt: now,
          payload: run,
        },
        {
          type: "message.updated",
          id: EventId.make("memory-mcp-message-created"),
          threadId: thread.id,
          runId: run.id,
          occurredAt: now,
          payload: message,
        },
      ],
    });
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      protocolVersion: "2025-06-18",
      clientCapabilities: {},
      clientInfo: { name: "memory-test", version: "1" },
      initializePayload: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "memory-test", version: "1" },
      },
      getClient: Effect.die("unused"),
    });
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "memory-test",
      thread: {
        threadId: thread.id,
        providerSessionId: "memory-session",
        providerInstanceId: thread.providerInstanceId,
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    };
    const call = (invocation: McpInvocationContext.McpInvocationScope, query: string) =>
      server
        .callTool({ name: "agent_desk_memory_recall", arguments: { query } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const threads = yield* ThreadManagement.ThreadManagementService;
    const shell = yield* threads.getThreadShell(thread.id);
    expect(shell?.activeRunId).toEqual(run.id);
    expect(yield* planMemoryTurn(threads, thread, message, false)).toMatchObject({ recall: "all" });
    expect(yield* lookupMemoryOrigin(threads, thread, run.id)).toBe(true);
    const result = yield* call(scope, "Build conventions");
    expect(recalls).toMatchObject([{ projectId: thread.projectId, sharedOnly: true }]);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ notes: ["Use Bun."] });
    const denied = yield* call(
      {
        ...scope,
        thread: undefined,
        client: { sessionId: "outside", label: "Outside", access: "read-only" },
      },
      "Build conventions",
    ).pipe(Effect.result);
    expect(denied._tag).toBe("Failure");
    expect(recalls).toHaveLength(1);
    const sensitive = yield* call(scope, "API token");
    expect(sensitive.structuredContent).toEqual({ notes: [] });
    expect(recalls).toHaveLength(1);
  }).pipe(Effect.provide(serverLayer));
});
