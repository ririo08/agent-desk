import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AgentDeskMemoryError,
  DEFAULT_AGENT_DESK_MEMORY,
  type AgentDeskMemoryScope,
} from "@t3tools/contracts/agentDeskMemory";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AgentMemoryExtractor } from "./AgentMemoryExtractor.ts";
import type { MemoryProvider } from "./MemoryProvider.ts";
import { layer, MemoryEngine, MemoryHooks } from "./MemoryManager.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";

const sameScope = (left: AgentDeskMemoryScope, right: AgentDeskMemoryScope): boolean => {
  if (left.kind === "global") return right.kind === "global";
  if (left.kind === "project")
    return right.kind === "project" && left.projectId === right.projectId;
  return (
    right.kind === "thread" &&
    left.projectId === right.projectId &&
    left.threadId === right.threadId
  );
};

describe("Agent Desk shared memory hooks", () => {
  it.effect(
    "isolates project and thread memory, handles disabled and paused states, and extracts only with an explicit model",
    () =>
      Effect.gen(function* () {
        const records: { scope: AgentDeskMemoryScope; text: string }[] = [];
        let extractionCalls = 0;
        let agentCalls = 0;
        const provider: MemoryProvider = {
          recall: async (scope, query) =>
            records
              .filter((record) => sameScope(scope, record.scope) && record.text.includes(query))
              .map((record) => record.text),
          store: async (scope, text) => {
            records.push({ scope, text });
          },
          list: async () => [],
          update: async () => {},
          remove: async () => {},
          fillMissingEmbeddings: async () => ({ repaired: 0, remaining: 0 }),
        };
        const base = Layer.mergeAll(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "agent-desk-memory-" }),
          ServerSettings.ServerSettingsService.layerTest(),
          Layer.succeed(MemoryEngine, {
            withProvider: (_state, _setup, use) =>
              Effect.tryPromise({
                try: () => use(provider),
                catch: () => new AgentDeskMemoryError({ message: "Fixture failed." }),
              }),
          }),
          Layer.succeed(AgentMemoryExtractor, {
            extract: (selection, projectId) =>
              Effect.sync(() => {
                expect(selection.instanceId).toBe("codex");
                expect(selection.model).toBe("selected-model");
                expect(projectId).toBe("project-a");
                agentCalls++;
                return {
                  notes: [{ scope: "project" as const, content: "Use the existing agent." }],
                };
              }),
          }),
          Layer.succeed(TextGenerators.TextGenerators, {
            runner: () => Effect.undefined,
            listModels: () => Effect.succeed({ models: [] }),
            extractMemory: () =>
              Effect.sync(() => {
                extractionCalls++;
                return {
                  notes: [
                    { scope: "project" as const, content: "Project uses Vitest." },
                    { scope: "thread" as const, content: "Pending Vitest migration." },
                  ],
                };
              }),
          }),
        ).pipe(Layer.provide(NodeServices.layer));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            const hooks = yield* MemoryHooks;
            const turn = {
              projectId: "project-a",
              threadId: "thread-one",
              messageId: "message-one",
              text: "The repository needs a durable test runner.",
              assistantText:
                "The verified project testing decision is to use Vitest. The Vitest migration is pending.",
            };
            expect(yield* hooks.captureAssistant(turn.projectId)).toBe(false);
            yield* hooks.store(turn);
            expect(records).toHaveLength(0);
            const enabled = {
              ...DEFAULT_AGENT_DESK_MEMORY,
              enabled: true,
              autoStore: true,
              extractor: {
                instanceId: ProviderInstanceId.make("local"),
                model: "test-model",
                baseUrl: "http://localhost:8888/v1",
              },
            };
            yield* settings.updateSettings({ agentDeskMemory: enabled });
            expect(yield* hooks.captureAssistant(turn.projectId)).toBe(true);
            yield* hooks.store(turn);
            expect(extractionCalls).toBe(1);
            expect(yield* hooks.recall({ ...turn, text: "Vitest" })).toEqual([
              "Pending Vitest migration.",
              "Project uses Vitest.",
            ]);
            expect(
              yield* hooks.recall({ ...turn, threadId: "thread-two", text: "Vitest" }),
            ).toEqual(["Project uses Vitest."]);
            records.push({ scope: { kind: "global" }, text: "Global Vitest preference." });
            expect(yield* hooks.recall({ ...turn, sharedOnly: true, text: "Vitest" })).toEqual([
              "Project uses Vitest.",
              "Global Vitest preference.",
            ]);
            yield* settings.updateSettings({ agentDeskMemory: { ...enabled, shareGlobal: false } });
            expect(yield* hooks.recall({ ...turn, sharedOnly: true, text: "Vitest" })).toEqual([
              "Project uses Vitest.",
            ]);
            yield* hooks.store({
              ...turn,
              sharedOnly: true,
              text: "Remember: child must not write",
            });
            expect(extractionCalls).toBe(1);
            expect(records.some((record) => record.text.includes("child must not write"))).toBe(
              false,
            );
            records.pop();
            yield* settings.updateSettings({ agentDeskMemory: enabled });
            expect(
              yield* hooks.recall({ ...turn, projectId: "project-b", text: "Vitest" }),
            ).toEqual([]);
            yield* hooks.store({ ...turn, text: "API token example", messageId: "sensitive" });
            expect(extractionCalls).toBe(1);
            yield* settings.updateSettings({
              agentDeskMemory: { ...enabled, excludedProjects: ["project-a"] },
            });
            yield* hooks.store(turn);
            expect(extractionCalls).toBe(1);
            expect(yield* hooks.recall({ ...turn, text: "Vitest" })).toEqual([]);
            yield* settings.updateSettings({
              agentDeskMemory: {
                ...enabled,
                excludedProjects: [],
                extractor: {
                  kind: "agent",
                  instanceId: ProviderInstanceId.make("codex"),
                  driver: ProviderDriverKind.make("codex"),
                  model: "selected-model",
                },
              },
            });
            expect(yield* hooks.captureAssistant(turn.projectId)).toBe(true);
            yield* hooks.store({ ...turn, messageId: "agent" });
            expect(agentCalls).toBe(1);
            expect(extractionCalls).toBe(1);
            expect(yield* hooks.recall({ ...turn, text: "existing agent" })).toEqual([
              "Use the existing agent.",
            ]);
            yield* hooks.store({
              ...turn,
              text: "API token example",
              messageId: "sensitive-agent",
            });
            expect(agentCalls).toBe(1);
            yield* settings.updateSettings({
              agentDeskMemory: { ...enabled, excludedProjects: [], extractor: null },
            });
            yield* hooks.store({ ...turn, text: "Remember: use Bun", messageId: "explicit" });
            expect(extractionCalls).toBe(1);
            expect(yield* hooks.recall({ ...turn, text: "Bun" })).toEqual(["Remember: use Bun"]);
            yield* settings.updateSettings({ agentDeskMemory: enabled });
            yield* hooks.store({
              ...turn,
              messageId: "completion",
              completionOnly: true,
              text: "Remember: already recorded",
              assistantText: "The delegated review completed, with the test runner confirmed.",
              reports: ["The project uses Vitest."],
            });
            expect(extractionCalls).toBe(2);
            expect(records.some((record) => record.text === "Remember: already recorded")).toBe(
              false,
            );
          }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(base)))),
        );
      }),
  );
});
