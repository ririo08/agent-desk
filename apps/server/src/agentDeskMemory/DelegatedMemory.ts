import type { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ProjectionStoreV2Error,
} from "../orchestration-v2/ProjectionStore.ts";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import { containsSensitiveMaterial, shouldUseMemory } from "./memoryPolicy.ts";

type Records = {
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: readonly K[],
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, ProjectionStoreV2Error | OrchestratorV2Error>;
};

export type MemoryTurnPlan = {
  readonly recall: "all" | "shared" | "none";
  readonly store: "user" | "completion" | "none";
  readonly sourceText: string;
};

const skip = (sourceText: string): MemoryTurnPlan => ({
  recall: "none",
  store: "none",
  sourceText,
});

const localThread = (thread: OrchestrationV2AppThread) =>
  thread.deletedAt === null &&
  thread.workflowRun === undefined &&
  thread.delegatedFrom == null &&
  (thread.linkOrigin === undefined || thread.linkOrigin.adopted === true);

const localChild = (thread: OrchestrationV2AppThread) =>
  localThread(thread) &&
  thread.lineage.relationshipToParent === "subagent" &&
  thread.creationSource === "mcp";

const runMessage = Effect.fn("DelegatedMemory.runMessage")(function* (
  records: Records,
  thread: OrchestrationV2AppThread,
  runId: RunId,
) {
  const { runs } = yield* records.getThreadRecords(thread.id, ["runs"], { runIds: [runId] });
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return undefined;
  const { messages } = yield* records.getThreadRecords(thread.id, ["messages"], {
    messageIds: [run.userMessageId],
  });
  return messages.find((message) => message.id === run.userMessageId);
});

// Follow only stored, same-project app-owned delegation edges. A scheduled or
// externally delegated origin must not acquire automatic recall through a child.
const originalUserMessage = Effect.fn("DelegatedMemory.originalUserMessage")(function* (
  records: Records,
  initialThread: OrchestrationV2AppThread,
  initialMessage: OrchestrationV2ConversationMessage,
) {
  let thread = initialThread;
  let message = initialMessage;
  const projectId = thread.projectId;
  for (let depth = 0; depth < 12; depth++) {
    if (!localThread(thread) || thread.projectId !== projectId) return undefined;
    if (isDelegatedAppThread(thread)) {
      if (
        !localChild(thread) ||
        thread.lineage.parentThreadId === null ||
        thread.forkedFrom?.type !== "node"
      )
        return undefined;
      const taskNodeId = thread.forkedFrom.nodeId;
      const { thread: parent, subagents } = yield* records.getThreadRecords(
        thread.lineage.parentThreadId,
        ["subagents"],
        { subagentIds: [taskNodeId] },
      );
      const task = subagents.find(
        (candidate) =>
          candidate.id === taskNodeId &&
          candidate.childThreadId === thread.id &&
          candidate.origin === "app_owned" &&
          candidate.remoteChild == null,
      );
      if (!task || task.runId === null || parent.projectId !== projectId) return undefined;
      const source = yield* runMessage(records, parent, task.runId);
      if (!source) return undefined;
      thread = parent;
      message = source;
    } else if (message.delegatedCompletion !== undefined) {
      const source = yield* runMessage(records, thread, message.delegatedCompletion.parentRunId);
      if (!source) return undefined;
      message = source;
    } else {
      return shouldUseMemory(message, false) ? message : undefined;
    }
  }
  return undefined;
});

export const planMemoryTurn = Effect.fn("DelegatedMemory.planMemoryTurn")(
  function* (
    records: Records,
    thread: OrchestrationV2AppThread,
    message: OrchestrationV2ConversationMessage,
    resume: boolean,
  ) {
    const none = skip(message.text);
    if (
      resume ||
      !localThread(thread) ||
      message.scheduledTaskId !== undefined ||
      message.text.trim().length === 0 ||
      message.text.trimStart().startsWith("/")
    )
      return none;
    if (isDelegatedAppThread(thread)) {
      if (
        !localChild(thread) ||
        !(
          shouldUseMemory(message, false) ||
          (message.createdBy === "agent" &&
            message.creationSource === "mcp" &&
            message.senderThreadId === thread.lineage.parentThreadId)
        )
      )
        return none;
      const source = yield* originalUserMessage(records, thread, message);
      return source && !containsSensitiveMaterial(source.text)
        ? ({ recall: "shared", store: "none", sourceText: message.text } satisfies MemoryTurnPlan)
        : none;
    }
    if (message.delegatedCompletion !== undefined) {
      const source = yield* originalUserMessage(records, thread, message);
      return source && !containsSensitiveMaterial(source.text)
        ? ({
            recall: "none",
            store: "completion",
            sourceText: source.text,
          } satisfies MemoryTurnPlan)
        : none;
    }
    return shouldUseMemory(message, false)
      ? ({ recall: "all", store: "user", sourceText: message.text } satisfies MemoryTurnPlan)
      : none;
  },
  (effect, _records, _thread, message) =>
    effect.pipe(Effect.orElseSucceed(() => skip(message.text))),
);

export function selectMemoryReports(
  subagents: readonly OrchestrationV2Subagent[],
  runId: RunId,
  completionTaskIds?: readonly NodeId[],
): string[] {
  const ids = completionTaskIds === undefined ? undefined : new Set(completionTaskIds);
  return [
    ...new Set(
      subagents.flatMap((task) => {
        if (
          task.status !== "completed" ||
          task.remoteChild != null ||
          task.workflow !== undefined ||
          task.result === null ||
          containsSensitiveMaterial(task.result)
        )
          return [];
        if (ids !== undefined) {
          if (
            !ids.has(task.id) ||
            task.origin !== "app_owned" ||
            !(
              task.completionDelivery?.state === "claimed" ||
              task.completionDelivery?.state === "delivered" ||
              (task.completionDelivery?.state === "acknowledged" &&
                task.completionDelivery.observedByRunId === runId)
            )
          )
            return [];
        } else if (
          task.runId !== runId ||
          (task.origin === "app_owned" &&
            (task.completionDelivery?.state !== "acknowledged" ||
              task.completionDelivery.observedByRunId !== runId))
        )
          return [];
        const result = task.result
          .replace(/```[\s\S]*?```/g, "[code omitted]")
          .trim()
          .slice(0, 600);
        return result ? [result] : [];
      }),
    ),
  ].slice(0, 4);
}

export const readMemoryReports = Effect.fn("DelegatedMemory.readMemoryReports")(
  function* (
    records: Records,
    thread: OrchestrationV2AppThread,
    runId: RunId,
    message: OrchestrationV2ConversationMessage,
  ) {
    const direct = yield* records.getThreadRecords(thread.id, ["subagents"], {
      subagentStatuses: ["completed"],
      subagentRunIds: [runId],
    });
    const reports = selectMemoryReports(direct.subagents, runId);
    const { messages } = yield* records.getThreadRecords(thread.id, ["messages"], {
      messageRunIds: [runId],
      messageRoles: ["user"],
    });
    // A completion can join an active parent as a steer instead of a new run.
    // Only use actually delivered cohorts tied to a natural user conversation.
    const completions = [
      ...new Map(
        [message, ...messages]
          .filter((candidate) => candidate.delegatedCompletion !== undefined)
          .map((candidate) => [candidate.id, candidate]),
      ).values(),
    ].slice(0, 4);
    for (const candidate of completions) {
      const completion = candidate.delegatedCompletion;
      if (!completion || reports.length >= 4) continue;
      const source = yield* originalUserMessage(records, thread, candidate);
      if (!source || containsSensitiveMaterial(source.text)) continue;
      const { subagents } = yield* records.getThreadRecords(thread.id, ["subagents"], {
        subagentStatuses: ["completed"],
        subagentIds: completion.taskIds,
        subagentRunIds: [completion.parentRunId],
      });
      reports.push(...selectMemoryReports(subagents, runId, completion.taskIds));
    }
    return [...new Set(reports)].slice(0, 4);
  },
  Effect.orElseSucceed(() => []),
);

export const lookupMemoryOrigin = Effect.fn("DelegatedMemory.lookupMemoryOrigin")(
  function* (records: Records, thread: OrchestrationV2AppThread, activeRunId: RunId) {
    const message = yield* runMessage(records, thread, activeRunId);
    if (!message || containsSensitiveMaterial(message.text)) return false;
    const plan = yield* planMemoryTurn(records, thread, message, false);
    return plan.recall !== "none";
  },
  Effect.orElseSucceed(() => false),
);
