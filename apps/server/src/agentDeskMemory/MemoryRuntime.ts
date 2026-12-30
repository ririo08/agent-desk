import type {
  AgentDeskEmbeddingStatus,
  AgentDeskMemorySettings,
} from "@t3tools/contracts/agentDeskMemory";
import {
  DEFAULT_AGENT_DESK_MEMORY,
  AgentDeskMemoryError,
} from "@t3tools/contracts/agentDeskMemory";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { createEmbeddingManager } from "./EmbeddingManager.ts";

export type ExtractionStatus = "untested" | "ready" | "unavailable";
export type MemoryStatus = "untested" | "ready" | "unavailable" | "degraded";
type Manager = ReturnType<typeof createEmbeddingManager>;
export class EmbeddingFactory extends Context.Reference<{
  readonly create: typeof createEmbeddingManager;
}>("agent-desk/memory/EmbeddingFactory", {
  defaultValue: () => ({ create: createEmbeddingManager }),
}) {}
export class MemoryRuntime extends Context.Reference<{
  readonly manager: Manager | null;
  readonly status: () => MemoryStatus;
  readonly mark: (status: MemoryStatus) => void;
  readonly extractionStatus: () => ExtractionStatus;
  readonly markExtraction: (status: ExtractionStatus) => void;
  readonly prepareEmbedding: (
    settings: AgentDeskMemorySettings,
  ) => Effect.Effect<string | undefined>;
}>("agent-desk/memory/Runtime", {
  defaultValue: () => ({
    manager: null,
    status: () => "untested",
    mark: () => {},
    extractionStatus: () => "untested",
    markExtraction: () => {},
    prepareEmbedding: () => Effect.undefined,
  }),
}) {}

export const embeddingError = () =>
  new AgentDeskMemoryError({
    message: "The managed embedding service is not available. Check its setup or use text search.",
  });

export const embeddingStatus = (
  manager: Manager | null,
): Effect.Effect<AgentDeskEmbeddingStatus | undefined> =>
  manager === null
    ? Effect.undefined
    : Effect.tryPromise({
        try: () => manager.status(),
        catch: embeddingError,
      }).pipe(Effect.orElseSucceed(() => undefined));

export const layer = Layer.effect(
  MemoryRuntime,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const factory = yield* EmbeddingFactory;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const platform = yield* HostProcess.Platform;
    const hostEnvironment = yield* HostProcess.Environment;
    const scope = yield* Effect.scope;
    const manager = yield* Effect.acquireRelease(
      Effect.sync(() => factory.create(config.stateDir, platform, hostEnvironment)),
      (value) =>
        Effect.tryPromise({ try: () => value.stop(), catch: embeddingError }).pipe(Effect.ignore),
    );
    let lastStatus: MemoryStatus = "untested";
    let lastExtraction: ExtractionStatus = "untested";
    const start = Effect.tryPromise({
      try: (signal) => manager.start(signal),
      catch: embeddingError,
    });
    const stop = Effect.tryPromise({ try: () => manager.stop(), catch: embeddingError }).pipe(
      Effect.ignore,
    );

    const reconcile = Effect.fn("MemoryRuntime.reconcile")(function* (
      settings: AgentDeskMemorySettings,
    ) {
      if (!settings.enabled || settings.embedding !== "local") {
        yield* stop;
        return;
      }
      const status = yield* embeddingStatus(manager);
      if (status?.installed && status.phase !== "ready" && status.phase !== "installing") {
        yield* start.pipe(Effect.ignore, Effect.forkIn(scope));
      }
    });
    // Start only an already installed engine. Downloads always require the explicit setup action.
    const changes = yield* serverSettings.subscribeChanges;
    yield* serverSettings.getSettings.pipe(
      Effect.flatMap((settings) =>
        reconcile(settings.agentDeskMemory ?? DEFAULT_AGENT_DESK_MEMORY),
      ),
      Effect.ignore,
    );
    yield* Stream.runForEach(changes, (settings) =>
      reconcile(settings.agentDeskMemory ?? DEFAULT_AGENT_DESK_MEMORY),
    ).pipe(Effect.forkIn(scope));

    return {
      manager,
      status: () => lastStatus,
      mark: (status: MemoryStatus) => {
        lastStatus = status;
      },
      extractionStatus: () => lastExtraction,
      markExtraction: (status: ExtractionStatus) => {
        lastExtraction = status;
      },
      prepareEmbedding: Effect.fn("MemoryRuntime.prepareEmbedding")(function* (
        settings: AgentDeskMemorySettings,
      ) {
        if (!settings.enabled || settings.embedding !== "local") return undefined;
        const status = yield* embeddingStatus(manager);
        if (status?.phase === "ready") {
          return yield* start.pipe(
            Effect.map((connection) => connection.url),
            Effect.orElseSucceed(() => undefined),
          );
        }
        if (status?.installed && status.phase !== "installing")
          yield* start.pipe(Effect.ignore, Effect.forkIn(scope));
        // A cold or unavailable embedding process must never block a normal user turn.
        return undefined;
      }),
    };
  }),
);
