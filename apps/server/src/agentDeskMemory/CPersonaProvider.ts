// oxlint-disable effecttsgo/node-builtin-import -- local sidecar process and its isolated storage directory.
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  AgentDeskMemoryError,
  type AgentDeskMemoryScope,
  type AgentDeskMemoryRecord,
} from "@t3tools/contracts/agentDeskMemory";
import { connectStdio } from "../mcp/StdioMcp.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import type { MemoryProvider } from "./MemoryProvider.ts";
import { MEMORY_AGENT, MEMORY_VERSION, scopeArguments } from "./memoryPolicy.ts";

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Invalid CPersona response.");
  return value as RecordValue;
}
type Call = (tool: string, args: RecordValue) => Promise<RecordValue>;

function environment(
  directory: string,
  embeddingUrl: string | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
  setup: boolean,
): NodeJS.ProcessEnv {
  const allowed =
    /^(?:PATH|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|USER|USERNAME|SYSTEMROOT|WINDIR|SYSTEMDRIVE|TEMP|TMP|TMPDIR|LOCALAPPDATA|APPDATA|LANG|LC_.*|PATHEXT)$/i;
  const installNetwork =
    /^(?:HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$/i;
  const env = Object.fromEntries(
    Object.entries(hostEnvironment).filter(
      ([key]) => allowed.test(key) || (setup && installNetwork.test(key)),
    ),
  );
  return {
    ...env,
    UV_CACHE_DIR: NodePath.join(directory, "uv-cache"),
    UV_PYTHON_INSTALL_DIR: NodePath.join(directory, "python"),
    UV_TOOL_DIR: NodePath.join(directory, "tools"),
    UV_NO_CONFIG: "1",
    UV_NO_PROGRESS: "1",
    UV_NO_TELEMETRY: "1",
    CPERSONA_DB_PATH: NodePath.join(directory, "cpersona.sqlite"),
    CPERSONA_TRANSPORT: "stdio",
    CPERSONA_UPDATE_CHECK: "false",
    CPERSONA_RECALL_LOG: "false",
    CPERSONA_EMBEDDING_MODE: embeddingUrl === undefined ? "none" : "http",
    ...(embeddingUrl === undefined ? {} : { CPERSONA_EMBEDDING_URL: embeddingUrl }),
    CPERSONA_EMBEDDING_MODEL: "bge-m3",
    CPERSONA_EMBEDDING_MODEL_MODE: "reject",
    NO_PROXY: setup
      ? [env.NO_PROXY ?? env.no_proxy, "127.0.0.1,localhost"].filter(Boolean).join(",")
      : "127.0.0.1,localhost",
  };
}

export const withCPersona = Effect.fn("CPersonaProvider.withCPersona")(function* <A>(
  stateDir: string,
  setup: boolean,
  use: (provider: MemoryProvider) => Promise<A>,
  options?: { readonly embeddingUrl?: string; readonly timeoutMs?: number },
) {
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const directory = NodePath.join(stateDir, "agent-desk-memory");
      await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
      if (signal.aborted) throw new Error("Memory operation cancelled.");
      // Fixed executable and arguments only. No tool-supplied command or environment, no shell.
      const args = [
        "--no-config",
        ...(setup ? [] : ["--offline"]),
        "--from",
        `cpersona==${MEMORY_VERSION}`,
        "cpersona",
      ];
      const spawnOptions = {
        cwd: directory,
        env: environment(directory, options?.embeddingUrl, hostEnvironment, setup),
        windowsHide: true,
        shell: false,
      };
      const child =
        platform === "win32"
          ? SpawnWorker.spawnPiped("uvx", args, spawnOptions)
          : LaunchedChild.spawnNative("uvx", args, {
              ...spawnOptions,
              detached: true,
              stdio: ["pipe", "pipe", "ignore"],
            });
      child.stderr?.resume();
      const connection = connectStdio(child, () => {}, { killOnClose: true });
      const close = () => connection.close();
      signal.addEventListener("abort", close, { once: true });
      let next = 1;
      try {
        await connection.initialize({
          jsonrpc: "2.0",
          id: next++,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "Agent Desk Memory", version: "1" },
          },
        });
        const call: Call = async (name, args) => {
          const response = await connection.ask(
            {
              jsonrpc: "2.0",
              id: next++,
              method: "tools/call",
              params: { name, arguments: args },
            },
            signal,
          );
          if (!response.result || response.result.isError === true)
            throw new Error("CPersona tool failed.");
          const result = response.result;
          const payload =
            result.structuredContent ??
            (Array.isArray(result.content)
              ? JSON.parse(String(object(result.content[0]).text))
              : undefined);
          const data = object(payload);
          if (data.ok === false || data.result === "rejected" || data.error)
            throw new Error("CPersona refused the operation.");
          return data;
        };
        return await use(providerFromCall(call));
      } finally {
        signal.removeEventListener("abort", close);
        close();
      }
    },
    catch: () =>
      new AgentDeskMemoryError({
        message: setup
          ? "Could not set up CPersona. Install uv (uvx on PATH), then try again."
          : "Memory unavailable. Check local setup and embedding service, or turn Memory off.",
      }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: `${options?.timeoutMs ?? (setup ? 120_000 : 5_000)} millis`,
      orElse: () =>
        Effect.fail(new AgentDeskMemoryError({ message: "Memory operation timed out." })),
    }),
  );
});

async function recallScope(call: Call, scope: AgentDeskMemoryScope, query: string) {
  const args = scopeArguments(scope);
  const result = await call("recall", { ...args, query: query.slice(0, 1200), limit: 4 });
  if (!Array.isArray(result.messages)) return [];
  return result.messages
    .toReversed()
    .flatMap((value: unknown) => {
      const row = object(value);
      if (typeof row.content !== "string") return [];
      // CPersona filters project and channel natively. Reject contradictory returned scope as well.
      if (row.project_id !== undefined && row.project_id !== args.project_id) return [];
      if (row.channel !== undefined && row.channel !== args.channel) return [];
      return [typeof row.excerpt === "string" ? row.excerpt : row.content];
    })
    .slice(0, 4);
}

async function list(call: Call, scope?: AgentDeskMemoryScope): Promise<AgentDeskMemoryRecord[]> {
  const args = scope ? scopeArguments(scope) : undefined;
  const response = await call("list_memories", {
    agent_id: MEMORY_AGENT,
    limit: 100,
    ...(args ? { project_id: args.project_id } : {}),
  });
  if (!Array.isArray(response.memories)) throw new Error("Unexpected memory listing.");
  return response.memories.flatMap((value: unknown) => {
    const row = object(value);
    if (
      row.agent_id !== MEMORY_AGENT ||
      typeof row.id !== "number" ||
      typeof row.content !== "string" ||
      typeof row.project_id !== "string" ||
      typeof row.channel !== "string"
    )
      return [];
    if (
      args &&
      (row.project_id !== args.project_id ||
        (scope?.kind !== "project" && row.channel !== args.channel))
    )
      return [];
    return [
      {
        id: row.id,
        content: row.content,
        projectId: row.project_id,
        channel: row.channel,
        locked: row.locked === true,
      },
    ];
  });
}

export function providerFromCall(call: Call): MemoryProvider {
  return {
    recall: (scope, query) => recallScope(call, scope, query),
    list: (scope) => list(call, scope),
    store: async (scope, content, id, origin = "User") => {
      await call("store", {
        ...scopeArguments(scope),
        ...(id === undefined ? {} : { id }),
        content,
        source: {
          type: origin,
          id: origin === "User" ? "agent-desk-user" : "agent-desk-extractor",
        },
      });
    },
    update: async (id, content) => {
      await call("update_memory", { agent_id: MEMORY_AGENT, memory_id: id, content });
    },
    remove: async (id) => {
      await call("delete_memory", { agent_id: MEMORY_AGENT, memory_id: id });
    },
    fillMissingEmbeddings: async () => {
      const check = (fix: boolean) =>
        call("check_health", { agent_id: MEMORY_AGENT, checks: ["null_embedding"], fix });
      const repair = await check(true);
      const verified = await check(false);
      const count = (data: RecordValue, key: string) =>
        Array.isArray(data.issues)
          ? data.issues.reduce((sum: number, value: unknown) => {
              const issue = object(value);
              return issue.type === "null_embedding" && typeof issue[key] === "number"
                ? sum + issue[key]
                : sum;
            }, 0)
          : 0;
      return { repaired: count(repair, "re_embedded"), remaining: count(verified, "count") };
    },
  };
}
