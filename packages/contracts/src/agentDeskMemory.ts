import * as Schema from "effect/Schema";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const AgentDeskMemoryApiExtractor = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  baseUrl: Schema.String,
});
export type AgentDeskMemoryApiExtractor = typeof AgentDeskMemoryApiExtractor.Type;
export const AgentDeskMemoryAgentExtractor = Schema.Struct({
  kind: Schema.Literal("agent"),
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});
export type AgentDeskMemoryAgentExtractor = typeof AgentDeskMemoryAgentExtractor.Type;
export const AgentDeskMemoryExtractor = Schema.Union([
  AgentDeskMemoryAgentExtractor,
  AgentDeskMemoryApiExtractor,
]);
export type AgentDeskMemoryExtractor = typeof AgentDeskMemoryExtractor.Type;
export const AgentDeskExtractedNotes = Schema.Struct({
  notes: Schema.Array(
    Schema.Struct({
      scope: Schema.Literals(["project", "thread"]),
      content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
    }),
  ).check(Schema.isMaxLength(3)),
});
export type AgentDeskExtractedNotes = typeof AgentDeskExtractedNotes.Type;

export const AgentDeskMemorySettings = Schema.Struct({
  enabled: Schema.Boolean,
  autoRecall: Schema.Boolean,
  autoStore: Schema.Boolean,
  shareGlobal: Schema.Boolean,
  embedding: Schema.Literals(["none", "local"]),
  extractor: Schema.optionalKey(Schema.NullOr(AgentDeskMemoryExtractor)),
  excludedProjects: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AgentDeskMemorySettings = typeof AgentDeskMemorySettings.Type;
export const DEFAULT_AGENT_DESK_MEMORY: AgentDeskMemorySettings = {
  enabled: false,
  autoRecall: true,
  autoStore: false,
  shareGlobal: true,
  embedding: "none",
};
const content = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000));
const scope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("global") }),
  Schema.Struct({ kind: Schema.Literal("project"), projectId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    projectId: Schema.String,
    threadId: Schema.String,
  }),
]);
export type AgentDeskMemoryScope = typeof scope.Type;
export const AgentDeskMemoryAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literals([
      "setup",
      "status",
      "embeddingSetup",
      "embeddingStart",
      "embeddingStop",
      "rebuild",
    ]),
  }),
  Schema.Struct({ action: Schema.Literal("list"), scope: Schema.optionalKey(scope) }),
  Schema.Struct({ action: Schema.Literal("add"), scope, content }),
  Schema.Struct({
    action: Schema.Literal("edit"),
    id: Schema.Int.check(Schema.isGreaterThan(0)),
    content,
  }),
  Schema.Struct({
    action: Schema.Literal("delete"),
    id: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);
export type AgentDeskMemoryAction = typeof AgentDeskMemoryAction.Type;
export const AgentDeskMemoryRecord = Schema.Struct({
  id: Schema.Number,
  projectId: Schema.String,
  channel: Schema.String,
  content: Schema.String,
  locked: Schema.Boolean,
});
export type AgentDeskMemoryRecord = typeof AgentDeskMemoryRecord.Type;
export const AgentDeskEmbeddingStatus = Schema.Struct({
  phase: Schema.Literals([
    "not-installed",
    "installing",
    "installed",
    "starting",
    "ready",
    "stopping",
    "error",
  ]),
  installed: Schema.Boolean,
  version: Schema.String,
  model: Schema.Literal("bge-m3"),
  dimensions: Schema.Literal(1024),
  detail: Schema.NullOr(Schema.String),
});
export type AgentDeskEmbeddingStatus = typeof AgentDeskEmbeddingStatus.Type;
export const AgentDeskMemoryResult = Schema.Struct({
  embedding: Schema.optionalKey(AgentDeskEmbeddingStatus),
  memoryStatus: Schema.optionalKey(
    Schema.Literals(["untested", "ready", "unavailable", "degraded"]),
  ),
  extractionStatus: Schema.optionalKey(Schema.Literals(["untested", "ready", "unavailable"])),
  indexRepair: Schema.optionalKey(
    Schema.Struct({ repaired: Schema.Number, remaining: Schema.Number }),
  ),
  records: Schema.Array(AgentDeskMemoryRecord),
});
export class AgentDeskMemoryError extends Schema.TaggedError<AgentDeskMemoryError>()(
  "AgentDeskMemoryError",
  { message: Schema.String },
) {}
