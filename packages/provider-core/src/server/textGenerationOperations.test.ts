import { it as effectIt } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

describe("extractAgentDeskMemory", () => {
  effectIt.effect("uses the exact model and structured notes without investigation", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const textGeneration = fromRunner("test", (request) => {
        expect(request.operation).toBe("extractAgentDeskMemory");
        expect(request.modelSelection).toEqual({ instanceId, model: "chosen" });
        expect(request.investigate).toBeUndefined();
        return decodeJsonReply(
          request,
          "test",
          '{"notes":[{"scope":"project","content":"Use Bun."}]}',
        );
      });
      expect(
        yield* textGeneration.extractAgentDeskMemory!({
          cwd: "/isolated",
          prompt: "Return only JSON.",
          modelSelection: { instanceId, model: "chosen" },
        }),
      ).toEqual({ notes: [{ scope: "project", content: "Use Bun." }] });
    }),
  );
});
