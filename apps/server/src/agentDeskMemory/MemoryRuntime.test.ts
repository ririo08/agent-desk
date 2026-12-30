import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_AGENT_DESK_MEMORY } from "@t3tools/contracts/agentDeskMemory";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { EmbeddingFactory, layer, MemoryRuntime } from "./MemoryRuntime.ts";
import type { EmbeddingManager, EmbeddingStatus } from "./EmbeddingManager.ts";

describe("Agent Desk managed embedding lifecycle", () => {
  it.effect("starts only when enabled and stops when disabled or disposed", () =>
    Effect.gen(function* () {
      let running = false;
      let stops = 0;
      let installs = 0;
      const started = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<void>();
      const status = (): EmbeddingStatus => ({
        phase: running ? "ready" : "installed",
        installed: true,
        version: "0.10.1",
        model: "bge-m3",
        dimensions: 1024,
        detail: null,
      });
      const manager: EmbeddingManager = {
        setup: async () => {
          installs++;
          return status();
        },
        start: async () => {
          running = true;
          started.resolve();
          return { url: "http://127.0.0.1:1/embed" };
        },
        status: async () => status(),
        stop: async () => {
          stops++;
          if (running) stopped.resolve();
          running = false;
        },
      };
      const base = Layer.mergeAll(
        ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "agent-desk-embedding-lifecycle-",
        }),
        ServerSettings.ServerSettingsService.layerTest(),
        Layer.succeed(EmbeddingFactory, { create: () => manager }),
      ).pipe(Layer.provide(NodeServices.layer));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const runtime = yield* MemoryRuntime;
          expect(running).toBe(false);
          expect(installs).toBe(0);
          const enabled = {
            ...DEFAULT_AGENT_DESK_MEMORY,
            enabled: true,
            embedding: "local" as const,
          };
          yield* settings.updateSettings({ agentDeskMemory: enabled });
          yield* Effect.promise(() => started.promise);
          expect(yield* runtime.prepareEmbedding(enabled)).toBe("http://127.0.0.1:1/embed");
          yield* settings.updateSettings({ agentDeskMemory: { ...enabled, enabled: false } });
          yield* Effect.promise(() => stopped.promise);
          expect(running).toBe(false);
          expect(installs).toBe(0);
        }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(base)))),
      );
      expect(running).toBe(false);
      expect(stops).toBeGreaterThanOrEqual(2);
    }),
  );
});
