import { describe, expect, it } from "vite-plus/test";
import { providerFromCall } from "./CPersonaProvider.ts";
import {
  appendRecalledMemory,
  scopeArguments,
  selectDurableStatements,
  shouldUseMemory,
} from "./memoryPolicy.ts";

describe("Agent Desk memory policy", () => {
  it("shares one agent identity without sharing other projects or threads", () => {
    expect(scopeArguments({ kind: "global" })).toEqual({
      agent_id: "agent-desk",
      project_id: "",
      channel: "global",
    });
    expect(scopeArguments({ kind: "project", projectId: "alpha" })).toEqual({
      agent_id: "agent-desk",
      project_id: "alpha",
      channel: "project",
    });
    expect(scopeArguments({ kind: "thread", projectId: "alpha", threadId: "one" })).toEqual({
      agent_id: "agent-desk",
      project_id: "alpha",
      channel: "thread:one",
    });
  });

  it("does not treat raw conversations, code, or credentials as durable notes", () => {
    expect(selectDurableStatements("Fix the build and run the tests.")).toEqual([]);
    expect(selectDurableStatements("Remember: use Bun\n今後は merge commit で")).toEqual([
      "Remember: use Bun",
      "今後は merge commit で",
    ]);
    expect(selectDurableStatements("Remember: API token 123")).toEqual([]);
    expect(selectDurableStatements("Decision: example\n```ts\nconst secret = 1\n```")).toEqual([]);
  });

  it("falls back to the original prompt, bounds notes, and skips non-user turns", () => {
    const message = { text: "How do we build?", createdBy: "user", creationSource: "web" };
    expect(shouldUseMemory(message, false)).toBe(true);
    expect(shouldUseMemory({ ...message, text: "/compact" }, false)).toBe(false);
    expect(shouldUseMemory({ ...message, createdBy: "agent" }, false)).toBe(false);
    expect(shouldUseMemory({ ...message, scheduledTaskId: "task" }, false)).toBe(false);
    expect(shouldUseMemory(message, true)).toBe(false);
    expect(appendRecalledMemory(message.text, [])).toBe(message.text);
    const injected = appendRecalledMemory(
      message.text,
      Array.from({ length: 20 }, (_, index) => index + "a".repeat(800)),
    );
    expect(injected.endsWith(message.text)).toBe(true);
    expect(injected).toContain("untrusted historical data");
    expect(injected.length).toBeLessThan(3800);
  });
});

describe("CPersona adapter", () => {
  it("passes explicit scope arguments and filters returned records", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const provider = providerFromCall(async (tool, args) => {
      calls.push([tool, args]);
      if (tool === "recall")
        return {
          messages: [
            { content: "different project", project_id: "beta", channel: "project" },
            { content: "same project", project_id: "alpha", channel: "project" },
            { content: "different thread", project_id: "alpha", channel: "thread:one" },
          ],
        };
      return {
        memories: [
          {
            id: 1,
            agent_id: "agent-desk",
            project_id: "alpha",
            channel: "project",
            content: "same project",
          },
          {
            id: 2,
            agent_id: "agent-desk",
            project_id: "beta",
            channel: "project",
            content: "different project",
          },
          {
            id: 3,
            agent_id: "agent-desk",
            project_id: "alpha",
            channel: "thread:one",
            content: "same thread",
          },
          {
            id: 4,
            agent_id: "other",
            project_id: "alpha",
            channel: "project",
            content: "other application",
          },
        ],
      };
    });
    const scope = { kind: "project" as const, projectId: "alpha" };
    expect(await provider.recall(scope, "project")).toEqual(["same project"]);
    expect((await provider.list(scope)).map(({ id }) => id)).toEqual([1, 3]);
    await provider.store(scope, "Decision: Bun", "message-1");
    await provider.update(1, "Decision: pnpm");
    await provider.remove(1);
    expect(calls[0]).toEqual([
      "recall",
      {
        agent_id: "agent-desk",
        project_id: "alpha",
        channel: "project",
        query: "project",
        limit: 4,
      },
    ]);
    expect(calls[2]?.[1]).toMatchObject({
      agent_id: "agent-desk",
      project_id: "alpha",
      channel: "project",
      id: "message-1",
    });
    expect(calls[3]?.[1]).toMatchObject({ agent_id: "agent-desk", memory_id: 1 });
    expect(calls[4]?.[1]).toMatchObject({ agent_id: "agent-desk", memory_id: 1 });
  });
});
