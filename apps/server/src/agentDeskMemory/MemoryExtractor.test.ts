import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { AgentDeskExtractedNotes } from "@t3tools/contracts/agentDeskMemory";
import { buildExtractionPrompt, filterExtractedNotes } from "./MemoryExtractor.ts";

describe("Agent Desk note extraction", () => {
  it("does not send short or credential-bearing turns to the extraction model", () => {
    expect(buildExtractionPrompt("hi", "hello")).toBeUndefined();
    expect(buildExtractionPrompt("Use this API key: 123456", "a".repeat(500))).toBeUndefined();
    expect(buildExtractionPrompt("a".repeat(80), "token=example")).toBeUndefined();
  });
  it("omits code and bounds the additional request", () => {
    const code = "```ts\nconst literal = 'example';\n```";
    const prompt = buildExtractionPrompt(
      "The project uses Bun. ".repeat(100),
      code + "Final decision: Bun. ".repeat(300),
    );
    expect(prompt).toContain("[code omitted]");
    expect(prompt).not.toContain("const literal");
    expect(prompt).toContain("Return only JSON");
    expect(prompt?.length).toBeLessThan(7000);
  });
  it("allows only project or thread notes and filters unsafe contents", () => {
    const decode = Schema.decodeUnknownSync(AgentDeskExtractedNotes);
    expect(() => decode({ notes: [{ scope: "global", content: "example" }] })).toThrow();
    expect(
      filterExtractedNotes(
        decode({
          notes: [
            { scope: "project", content: "Project uses Bun." },
            { scope: "thread", content: "Remember this token: example" },
          ],
        }),
      ),
    ).toEqual([{ scope: "project", content: "Project uses Bun." }]);
  });
});
