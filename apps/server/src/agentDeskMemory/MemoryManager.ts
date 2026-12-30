import {
  AgentDeskMemoryError,
  DEFAULT_AGENT_DESK_MEMORY,
  type AgentDeskMemoryAction,
  type AgentDeskMemoryScope,
  type AgentDeskMemorySettings,
} from "@t3tools/contracts/agentDeskMemory";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { withCPersona } from "./CPersonaProvider.ts";
import { selectDurableStatements } from "./memoryPolicy.ts";

type Turn = { projectId: string; threadId: string; messageId: string; text: string };
export class MemoryHooks extends Context.Reference<{
  readonly recall: (turn: Turn) => Effect.Effect<readonly string[]>;
  readonly store: (turn: Turn) => Effect.Effect<void>;
}>("agent-desk/memory/MemoryHooks", {
  defaultValue: () => ({ recall: () => Effect.succeed([]), store: () => Effect.void }),
}) {}

function scopes(turn: Turn, settings: AgentDeskMemorySettings): AgentDeskMemoryScope[] {
  return [
    { kind: "thread", projectId: turn.projectId, threadId: turn.threadId },
    { kind: "project", projectId: turn.projectId },
    ...(settings.shareGlobal ? [{ kind: "global" } as const] : []),
  ];
}
export const layer = Layer.effect(
  MemoryHooks,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    // Every operation reads current settings: disabling Memory stops future recall and writes.
    const settings = serverSettings.getSettings.pipe(
      Effect.map((value) => value.agentDeskMemory ?? DEFAULT_AGENT_DESK_MEMORY),
    );
    return {
      recall: (turn: Turn) =>
        Effect.gen(function* () {
          const value = yield* settings;
          if (!value.enabled || !value.autoRecall) return [];
          const recalled = yield* withCPersona(config.stateDir, value, false, async (provider) => {
            const hits = await Promise.all(
              scopes(turn, value).map((scope) => provider.recall(scope, turn.text)),
            );
            return hits.flat();
          });
          return recalled;
        }).pipe(Effect.catch(() => Effect.succeed([]))),
      store: (turn: Turn) =>
        Effect.gen(function* () {
          const value = yield* settings;
          if (!value.enabled || !value.autoStore) return;
          const statements = selectDurableStatements(turn.text);
          if (statements.length === 0) return;
          yield* withCPersona(config.stateDir, value, false, async (provider) => {
            for (const [index, content] of statements.entries()) {
              await provider.store(
                /^(?:thread memory|引き継ぎ)[:：]/i.test(content)
                  ? { kind: "thread", projectId: turn.projectId, threadId: turn.threadId }
                  : { kind: "project", projectId: turn.projectId },
                content,
                `${turn.messageId}:${index}`,
              );
            }
          });
        }).pipe(Effect.ignore),
    };
  }),
);

export const manage = (
  stateDir: string,
  settings: AgentDeskMemorySettings,
  input: AgentDeskMemoryAction,
) =>
  withCPersona(stateDir, settings, input.action === "setup", async (provider) => {
    switch (input.action) {
      case "add":
        await provider.store(input.scope, input.content);
        break;
      case "edit":
        await provider.update(input.id, input.content);
        break;
      case "delete":
        await provider.remove(input.id);
        break;
      case "list":
      case "setup":
        break;
    }
    return { records: await provider.list(input.action === "list" ? input.scope : undefined) };
  });

export const settingsError = () =>
  new AgentDeskMemoryError({ message: "Could not read Memory settings." });
