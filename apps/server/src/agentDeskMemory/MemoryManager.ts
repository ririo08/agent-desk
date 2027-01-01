import {
  AgentDeskMemoryError,
  DEFAULT_AGENT_DESK_MEMORY,
  type AgentDeskMemoryAction,
  type AgentDeskMemoryScope,
  type AgentDeskMemorySettings,
  type AgentDeskMemoryExtractor,
  type AgentDeskMemoryRecord,
  type AgentDeskEmbeddingStatus,
} from "@t3tools/contracts/agentDeskMemory";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { AgentMemoryExtractor } from "./AgentMemoryExtractor.ts";
import { withCPersona } from "./CPersonaProvider.ts";
import { buildExtractionPrompt, filterExtractedNotes } from "./MemoryExtractor.ts";
import { embeddingError, embeddingStatus, MemoryRuntime } from "./MemoryRuntime.ts";
import { containsSensitiveMaterial, selectDurableStatements } from "./memoryPolicy.ts";

export class MemoryEngine extends Context.Reference<{ readonly withProvider: typeof withCPersona }>(
  "agent-desk/memory/Engine",
  { defaultValue: () => ({ withProvider: withCPersona }) },
) {}

type Turn = {
  projectId: string;
  threadId: string;
  messageId: string;
  text: string;
  assistantText?: string;
  sharedOnly?: boolean;
  completionOnly?: boolean;
  reports?: readonly string[];
};
export class MemoryHooks extends Context.Reference<{
  readonly recall: (turn: Turn) => Effect.Effect<readonly string[]>;
  readonly store: (turn: Turn) => Effect.Effect<void>;
  readonly captureAssistant: (projectId: string) => Effect.Effect<boolean>;
}>("agent-desk/memory/MemoryHooks", {
  defaultValue: () => ({
    recall: () => Effect.succeed([]),
    store: () => Effect.void,
    captureAssistant: () => Effect.succeed(false),
  }),
}) {}

function scopes(turn: Turn, settings: AgentDeskMemorySettings): AgentDeskMemoryScope[] {
  return [
    ...(turn.sharedOnly
      ? []
      : [{ kind: "thread", projectId: turn.projectId, threadId: turn.threadId } as const]),
    { kind: "project", projectId: turn.projectId },
    ...(settings.shareGlobal ? [{ kind: "global" } as const] : []),
  ];
}

const active = (settings: AgentDeskMemorySettings, projectId: string) =>
  settings.enabled && !settings.excludedProjects?.includes(projectId);

const sameExtractor = (
  current: AgentDeskMemoryExtractor | null | undefined,
  selected: AgentDeskMemoryExtractor,
) =>
  current?.instanceId === selected.instanceId &&
  current.model === selected.model &&
  ("kind" in selected
    ? "kind" in current && current.driver === selected.driver
    : "baseUrl" in current && current.baseUrl === selected.baseUrl);

export const layer = Layer.effect(
  MemoryHooks,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const runtime = yield* MemoryRuntime;
    const engine = yield* MemoryEngine;
    const generators = Option.getOrUndefined(
      yield* Effect.serviceOption(TextGenerators.TextGenerators),
    );
    const agents = yield* AgentMemoryExtractor;
    // Read current settings on each operation. A disabled project or feature neither reads nor writes memory.
    const settings = serverSettings.getSettings.pipe(
      Effect.map((value) => value.agentDeskMemory ?? DEFAULT_AGENT_DESK_MEMORY),
    );
    const persistNotes = Effect.fn("MemoryHooks.persistNotes")(function* (
      turn: Turn,
      value: AgentDeskMemorySettings,
      notes: readonly { readonly scope: "project" | "thread"; readonly content: string }[],
      origin: "explicit" | "extracted",
    ) {
      const embeddingUrl = yield* runtime.prepareEmbedding(value);
      yield* engine
        .withProvider(
          config.stateDir,
          false,
          async (provider) => {
            for (const [index, note] of notes.entries())
              await provider.store(
                note.scope === "thread"
                  ? { kind: "thread", projectId: turn.projectId, threadId: turn.threadId }
                  : { kind: "project", projectId: turn.projectId },
                note.content,
                `${turn.messageId}:${origin}:${index}`,
                origin === "explicit" ? "User" : "Agent",
              );
          },
          embeddingUrl === undefined ? {} : { embeddingUrl },
        )
        .pipe(Effect.tapError(() => Effect.sync(() => runtime.mark("unavailable"))));
    });
    return {
      captureAssistant: Effect.fn("MemoryHooks.captureAssistant")(
        function* (projectId: string) {
          const value = yield* settings;
          return (
            active(value, projectId) &&
            value.autoStore &&
            value.extractor != null &&
            ("kind" in value.extractor
              ? agents.extract !== undefined
              : generators?.extractMemory !== undefined)
          );
        },
        Effect.orElseSucceed(() => false),
      ),
      recall: Effect.fn("MemoryHooks.recall")(
        function* (turn: Turn) {
          const value = yield* settings;
          if (
            !active(value, turn.projectId) ||
            !value.autoRecall ||
            containsSensitiveMaterial(turn.text)
          )
            return [];
          const embeddingUrl = yield* runtime.prepareEmbedding(value);
          const gathered: string[][] = [];
          const recalled = yield* engine
            .withProvider(
              config.stateDir,
              false,
              async (provider) => {
                const results = await Promise.allSettled(
                  scopes(turn, value).map(async (scope, index) => {
                    gathered[index] = [...(await provider.recall(scope, turn.text))];
                  }),
                );
                if (results.every((result) => result.status === "rejected"))
                  throw new Error("All memory scopes failed.");
                return {
                  notes: gathered.flat(),
                  partial: results.some((result) => result.status === "rejected"),
                };
              },
              { timeoutMs: 2500, ...(embeddingUrl === undefined ? {} : { embeddingUrl }) },
            )
            .pipe(
              Effect.tap((result) =>
                Effect.sync(() =>
                  runtime.mark(
                    result.partial || (value.embedding === "local" && embeddingUrl === undefined)
                      ? "degraded"
                      : "ready",
                  ),
                ),
              ),
              Effect.map((result) => result.notes),
              Effect.orElseSucceed(() => {
                runtime.mark(gathered.length ? "degraded" : "unavailable");
                return gathered.flat();
              }),
            );
          return recalled;
        },
        Effect.orElseSucceed(() => []),
      ),
      store: Effect.fn("MemoryHooks.store")(
        function* (turn: Turn) {
          const value = yield* settings;
          if (turn.sharedOnly || !active(value, turn.projectId) || !value.autoStore) return;
          const explicit = (turn.completionOnly ? [] : selectDurableStatements(turn.text)).map(
            (content) => ({
              scope: /^(?:thread memory|引き継ぎ)[:：]/i.test(content)
                ? ("thread" as const)
                : ("project" as const),
              content,
            }),
          );
          // Persist explicit user decisions immediately, before any additional model request.
          if (explicit.length > 0) yield* persistNotes(turn, value, explicit, "explicit");
          const prompt =
            value.extractor && turn.assistantText !== undefined
              ? buildExtractionPrompt(turn.text, turn.assistantText, turn.reports)
              : undefined;
          if (!prompt || !value.extractor) return;
          const selected = value.extractor;
          const extract =
            "kind" in selected
              ? agents.extract?.(selected, turn.projectId, prompt)
              : generators?.extractMemory?.(selected, prompt);
          if (extract === undefined) return;
          const beforeExtraction = yield* settings;
          if (
            !active(beforeExtraction, turn.projectId) ||
            !beforeExtraction.autoStore ||
            !sameExtractor(beforeExtraction.extractor, value.extractor)
          )
            return;
          const extracted = yield* extract.pipe(
            Effect.timeoutOrElse({
              duration: "25 seconds",
              orElse: () =>
                Effect.fail(new AgentDeskMemoryError({ message: "Memory extraction timed out." })),
            }),
            Effect.tap(() => Effect.sync(() => runtime.markExtraction("ready"))),
            Effect.map(filterExtractedNotes),
            Effect.orElseSucceed(() => {
              runtime.markExtraction("unavailable");
              return [];
            }),
          );
          if (extracted.length === 0) return;
          // Pausing or changing the selected endpoint during extraction prevents stale writes.
          const latest = yield* settings;
          if (
            !active(latest, turn.projectId) ||
            !latest.autoStore ||
            !sameExtractor(latest.extractor, value.extractor)
          )
            return;
          const explicitContent = new Set(explicit.map((note) => note.content));
          const notes = extracted
            .filter((note) => !explicitContent.has(note.content))
            .slice(0, 3 - explicit.length);
          if (notes.length > 0) yield* persistNotes(turn, latest, notes, "extracted");
        },
        (effect) => effect.pipe(Effect.ignore),
      ),
    };
  }),
);

export const manage = Effect.fn("AgentDeskMemory.manage")(function* (
  stateDir: string,
  settings: AgentDeskMemorySettings,
  input: AgentDeskMemoryAction,
) {
  const runtime = yield* MemoryRuntime;
  const engine = yield* MemoryEngine;
  const manager = runtime.manager;
  const result = (
    records: readonly AgentDeskMemoryRecord[],
    embedding?: AgentDeskEmbeddingStatus,
    indexRepair?: { readonly repaired: number; readonly remaining: number },
  ) => ({
    records,
    memoryStatus: runtime.status(),
    extractionStatus: runtime.extractionStatus(),
    ...(embedding === undefined ? {} : { embedding }),
    ...(indexRepair === undefined ? {} : { indexRepair }),
  });
  if (input.action === "status") return result([], yield* embeddingStatus(manager));
  if (
    input.action === "embeddingSetup" ||
    input.action === "embeddingStart" ||
    input.action === "embeddingStop"
  ) {
    if (manager === null) return yield* embeddingError();
    if (input.action === "embeddingStop") {
      yield* Effect.tryPromise({ try: () => manager.stop(), catch: embeddingError });
    } else if (!settings.enabled || settings.embedding !== "local") {
      return yield* new AgentDeskMemoryError({
        message: "Enable Memory and local embeddings first.",
      });
    } else if (input.action === "embeddingSetup") {
      yield* Effect.tryPromise({ try: (signal) => manager.setup(signal), catch: embeddingError });
    } else {
      yield* Effect.tryPromise({ try: (signal) => manager.start(signal), catch: embeddingError });
    }
    return result([], yield* embeddingStatus(manager));
  }
  let embeddingUrl =
    input.action === "setup" ? undefined : yield* runtime.prepareEmbedding(settings);
  if (input.action === "rebuild") {
    if (manager === null || !settings.enabled || settings.embedding !== "local")
      return yield* embeddingError();
    embeddingUrl = (yield* Effect.tryPromise({
      try: (signal) => manager.start(signal),
      catch: embeddingError,
    })).url;
  }
  const updated = yield* engine
    .withProvider(
      stateDir,
      input.action === "setup",
      async (provider) => {
        let indexRepair: { readonly repaired: number; readonly remaining: number } | undefined;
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
          case "rebuild":
            indexRepair = await provider.fillMissingEmbeddings();
            break;
          case "list":
          case "setup":
            break;
        }
        return {
          records: await provider.list(input.action === "list" ? input.scope : undefined),
          indexRepair,
        };
      },
      {
        ...(embeddingUrl === undefined ? {} : { embeddingUrl }),
        ...(input.action === "rebuild" ? { timeoutMs: 120_000 } : {}),
      },
    )
    .pipe(
      Effect.tap(() =>
        Effect.sync(() =>
          runtime.mark(
            settings.embedding === "local" && embeddingUrl === undefined ? "degraded" : "ready",
          ),
        ),
      ),
      Effect.tapError(() => Effect.sync(() => runtime.mark("unavailable"))),
    );
  return result(updated.records, yield* embeddingStatus(manager), updated.indexRepair);
});

export const settingsError = () =>
  new AgentDeskMemoryError({ message: "Could not read Memory settings." });
