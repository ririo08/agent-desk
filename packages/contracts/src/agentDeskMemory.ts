import * as Schema from "effect/Schema";

export const AgentDeskMemorySettings = Schema.Struct({
  enabled: Schema.Boolean,
  autoRecall: Schema.Boolean,
  autoStore: Schema.Boolean,
  shareGlobal: Schema.Boolean,
  embedding: Schema.Literals(["none", "local"]),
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
  Schema.Struct({ action: Schema.Literal("setup") }),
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
export const AgentDeskMemoryResult = Schema.Struct({
  records: Schema.Array(AgentDeskMemoryRecord),
});
export class AgentDeskMemoryError extends Schema.TaggedError<AgentDeskMemoryError>()(
  "AgentDeskMemoryError",
  { message: Schema.String },
) {}
