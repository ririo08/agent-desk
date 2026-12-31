import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  decodeJsonReply,
  fromRunner,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";
import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentMemoryExtractor, layer } from "./AgentMemoryExtractor.ts";

it.effect("routes only to the selected existing agent/model and honors project opt-outs", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const projectId = ProjectId.make("project-a");
    const fs = yield* FileSystem.FileSystem;
    const calls: string[] = [];
    let enabled = true;
    const snapshot: ServerProvider = {
      instanceId,
      driver,
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      version: null,
      checkedAt: "1970-01-01T00:00:00Z",
      models: [{ slug: "chosen", name: "Chosen", isCustom: true, capabilities: null }],
      slashCommands: [],
      skills: [],
    };
    const instance: ProviderInstance = {
      instanceId,
      driverKind: driver,
      continuationIdentity: { driverKind: driver, continuationKey: instanceId },
      displayName: undefined,
      get enabled() {
        return enabled;
      },
      snapshot: {
        resolveMaintenance: () =>
          Effect.succeed({ provider: driver, packageName: null, update: null }),
        getSnapshot: Effect.succeed(snapshot),
        refresh: Effect.succeed(snapshot),
        streamChanges: Stream.empty,
        applyUsageLimits: () => Effect.void,
      },
      orchestrationAdapter: StubAdapter.make({
        key: instanceId,
        config: { driver },
        calls: Calls.make(Quiescence.makeController().tracker),
        turns: new Map(),
      }),
      textGeneration: fromRunner("test", (request) =>
        Effect.sync(() => {
          expect(request.modelSelection).toEqual({ instanceId, model: "chosen" });
          expect(request.investigate).toBeUndefined();
          calls.push(request.cwd);
        }).pipe(
          Effect.andThen(
            decodeJsonReply(
              request,
              "Test",
              '{"notes":[{"scope":"project","content":"Use Bun."}]}',
            ),
          ),
        ),
      ),
    };
    const registry = Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
        ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          ...empty,
          getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
          listInstances: Effect.succeed([instance]),
        }),
      ),
    ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
    const base = Layer.mergeAll(
      registry,
      ServerSettings.ServerSettingsService.layerTest(),
      NodeServices.layer,
    );
    yield* Effect.gen(function* () {
      const memory = yield* AgentMemoryExtractor;
      const settings = yield* ServerSettings.ServerSettingsService;
      const selection = { kind: "agent" as const, instanceId, driver, model: "chosen" };
      const extract = memory.extract!;
      expect(yield* extract(selection, projectId, "Extract notes.")).toEqual({
        notes: [{ scope: "project", content: "Use Bun." }],
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toBe(process.cwd());
      expect(yield* fs.exists(calls[0]!)).toBe(false);
      expect(
        (yield* extract({ ...selection, model: "missing" }, projectId, "Extract notes.").pipe(
          Effect.result,
        ))._tag,
      ).toBe("Failure");
      expect(
        (yield* extract(
          { ...selection, instanceId: ProviderInstanceId.make("missing") },
          projectId,
          "Extract notes.",
        ).pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(
        (yield* extract(
          { ...selection, driver: ProviderDriverKind.make("claudeAgent") },
          projectId,
          "Extract notes.",
        ).pipe(Effect.result))._tag,
      ).toBe("Failure");
      enabled = false;
      expect(
        (yield* extract(selection, projectId, "Extract notes.").pipe(Effect.result))._tag,
      ).toBe("Failure");
      enabled = true;
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      });
      expect(
        (yield* extract(selection, projectId, "Extract notes.").pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(calls).toHaveLength(1);
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(base))));
  }).pipe(Effect.provide(NodeServices.layer)),
);
