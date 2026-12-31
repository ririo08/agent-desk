import type {
  AgentDeskExtractedNotes,
  AgentDeskMemoryAgentExtractor,
} from "@t3tools/contracts/agentDeskMemory";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

const unavailable = () =>
  new TextGenerationError({
    operation: "extractAgentDeskMemory",
    detail: "The explicitly selected coding agent or model is unavailable.",
  });

export class AgentMemoryExtractor extends Context.Reference<{
  readonly extract?: (
    selection: AgentDeskMemoryAgentExtractor,
    projectId: string,
    prompt: string,
  ) => Effect.Effect<AgentDeskExtractedNotes, TextGenerationError>;
}>("agent-desk/memory/AgentMemoryExtractor", { defaultValue: () => ({}) }) {}

export const layer = Layer.effect(
  AgentMemoryExtractor,
  Effect.gen(function* () {
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const fs = yield* FileSystem.FileSystem;
    return {
      extract: Effect.fn("AgentMemoryExtractor.extract")(function* (
        selection: AgentDeskMemoryAgentExtractor,
        projectId: string,
        prompt: string,
      ) {
        return yield* gate.execute(
          selection.instanceId,
          Effect.gen(function* () {
            const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(unavailable));
            const instance = yield* registry.getInstance(selection.instanceId);
            if (
              !instance?.enabled ||
              instance.driverKind !== selection.driver ||
              !resolveProjectProviderInstanceEnabled(
                settings,
                ProjectId.make(projectId),
                selection.instanceId,
              ) ||
              instance.textGeneration.extractAgentDeskMemory === undefined
            )
              return yield* unavailable();
            const snapshot = yield* instance.snapshot.getSnapshot;
            const model = snapshot.models.find((item) => item.slug === selection.model);
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            if (
              !snapshot.enabled ||
              !snapshot.installed ||
              snapshot.status === "error" ||
              snapshot.auth.status === "unauthenticated" ||
              !isProviderAvailable(snapshot) ||
              !isProviderTextGenerationCapable(snapshot) ||
              !model ||
              model.supportsTextGeneration === false ||
              exhaustedUsageWindow(snapshot, now, selection.model)
            )
              return yield* unavailable();
            // Isolate the helper from project instructions/files. Reuse the native provider's existing
            // structured text-generation runner (not a normal coding session), without provider fallback.
            const cwd = yield* fs
              .makeTempDirectoryScoped({ prefix: "agent-desk-memory-extract-" })
              .pipe(Effect.mapError(unavailable));
            return yield* instance.textGeneration.extractAgentDeskMemory({
              cwd,
              prompt,
              modelSelection: { instanceId: selection.instanceId, model: selection.model },
            });
          }).pipe(Effect.scoped),
        );
      }),
    };
  }),
).pipe(Layer.provide(ProviderInstallationGate.layer));
