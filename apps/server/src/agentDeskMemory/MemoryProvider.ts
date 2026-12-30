import type {
  AgentDeskMemoryRecord,
  AgentDeskMemoryScope,
} from "@t3tools/contracts/agentDeskMemory";

/** Provider-independent operations. Only an engine adapter knows MCP tool names and response shapes. */
export interface MemoryProvider {
  readonly recall: (scope: AgentDeskMemoryScope, query: string) => Promise<readonly string[]>;
  readonly list: (scope?: AgentDeskMemoryScope) => Promise<readonly AgentDeskMemoryRecord[]>;
  readonly store: (
    scope: AgentDeskMemoryScope,
    content: string,
    id?: string,
    origin?: "User" | "Agent",
  ) => Promise<void>;
  readonly update: (id: number, content: string) => Promise<void>;
  readonly remove: (id: number) => Promise<void>;
  readonly fillMissingEmbeddings: () => Promise<{
    readonly repaired: number;
    readonly remaining: number;
  }>;
}
