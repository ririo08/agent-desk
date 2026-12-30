// oxlint-disable effecttsgo/node-builtin-import -- This module owns private local processes, files and an HTTP listener.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeTimersPromises from "node:timers/promises";

export const CEMBEDDING_VERSION = "0.10.1";
const ONNX_RUNTIME_VERSION = "1.32.0";
const WINDOWS_RUNTIME_VERSION = "14.51.36231";
const MODEL_REVISION = "4de13258303883538bd53b696b452bf8099f0858";
const MODEL_REPOSITORY = "Xenova/bge-m3";
// Pinned Hugging Face repository LFS SHA-256 digests for the exact int8 ONNX model
// that CEmbedding 0.10.1 expects, not a floating resolve/main or a pickle file.
const MODEL_FILES = [
  {
    path: "onnx/model_int8.onnx",
    name: "model.onnx",
    size: 568456694,
    sha256: "a206e10e995aa2a833924bcd725ba5dd6c3425cd34bac3cf2b5677cd2a1c51d6",
  },
  {
    path: "tokenizer.json",
    name: "tokenizer.json",
    size: 17082821,
    sha256: "6710678b12670bc442b99edc952c4d996ae309a7020c1fa0096dd245c2faf790",
  },
  {
    path: "sentencepiece.bpe.model",
    name: "sentencepiece.bpe.model",
    size: 5069051,
    sha256: "cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865",
  },
] as const;
const LOOPBACK = "127.0.0.1";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_IN_FLIGHT = 4;
const INSTALL_TIMEOUT = 20 * 60_000;
const START_TIMEOUT = 120_000;
const REQUEST_TIMEOUT = 60_000;
const RETRY_DELAY = 30_000;
const INSTALL_MARKER = JSON.stringify({ version: CEMBEDDING_VERSION, revision: MODEL_REVISION });

export type EmbeddingStatus = {
  readonly phase:
    | "not-installed"
    | "installing"
    | "installed"
    | "starting"
    | "ready"
    | "stopping"
    | "error";
  readonly installed: boolean;
  readonly version: string;
  readonly model: "bge-m3";
  readonly dimensions: 1024;
  readonly detail: string | null;
};

// Internal only: URL includes a random credential for CPersona's HTTP mode. Never
// expose it in settings, RPC, telemetry, renderers, logs, or returned status.
export type EmbeddingConnection = { readonly url: string };
export interface EmbeddingManager {
  readonly setup: (signal?: AbortSignal) => Promise<EmbeddingStatus>;
  readonly start: (signal?: AbortSignal) => Promise<EmbeddingConnection>;
  readonly status: () => Promise<EmbeddingStatus>;
  readonly stop: () => Promise<void>;
}

type Child =
  | NodeChildProcess.ChildProcess
  | ReturnType<typeof import("../process/SpawnWorker.ts").spawnPiped>;
type RunningChild = {
  readonly child: Child;
  readonly done: Promise<{ code: number | null; error: boolean }>;
  readonly exited: () => boolean;
  readonly releaseStartup: () => void;
  readonly stop: () => Promise<void>;
};
type ResidentRecord = { readonly port: number; readonly token: string };
type Bridge = {
  readonly connection: EmbeddingConnection;
  readonly stop: () => Promise<void>;
};
type Backend = {
  readonly home: string;
  readonly process: RunningChild;
  readonly record: ResidentRecord;
  readonly bridge: Bridge;
};
type Operation = {
  readonly kind: "setup" | "start";
  readonly controller: AbortController;
  readonly promise: Promise<EmbeddingConnection>;
};

function abortError() {
  return new Error("Local embedding operation cancelled.");
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError());
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort))
      .catch(() => {});
  });
}

function privateEnvironment(
  directory: string,
  home: string,
  hostEnvironment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const allowed =
    /^(?:PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|TEMP|TMP|TMPDIR|LANG|LC_.*|PATHEXT|USER|USERNAME)$/i;
  return {
    ...Object.fromEntries(Object.entries(hostEnvironment).filter(([key]) => allowed.test(key))),
    HOME: home,
    USERPROFILE: home,
    APPDATA: NodePath.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: NodePath.join(home, "AppData", "Local"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
    UV_CACHE_DIR: NodePath.join(directory, "uv-cache"),
    UV_PYTHON_INSTALL_DIR: NodePath.join(directory, "python"),
    UV_TOOL_DIR: NodePath.join(directory, "tools"),
    UV_NO_CONFIG: "1",
    UV_NO_PROGRESS: "1",
    UV_NO_TELEMETRY: "1",
    ORT_DISABLE_TELEMETRY: "1",
    NO_PROXY: LOOPBACK,
  };
}

export function embeddingArguments(
  platform: NodeJS.Platform,
  offline: boolean,
  command: "cembedding" | "cembedding-download-model",
): string[] {
  return [
    "--no-config",
    ...(offline ? ["--offline", "--no-python-downloads"] : []),
    "--python",
    "3.12",
    "--from",
    `cembedding[onnx]==${CEMBEDDING_VERSION}`,
    "--with",
    `onnxruntime==${ONNX_RUNTIME_VERSION}`,
    ...(platform === "win32" ? ["--with", `msvc-runtime==${WINDOWS_RUNTIME_VERSION}`] : []),
    command,
    ...(command === "cembedding-download-model" ? ["--help"] : []),
  ];
}

export function embeddingEnvironment(
  directory: string,
  home: string,
  modelDir: string,
  offline: boolean,
  hostEnvironment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...privateEnvironment(directory, home, hostEnvironment),
    // A configured proxy/CA can be needed for the explicitly requested public package
    // install (corporate networks). The running model never receives these settings.
    ...(!offline
      ? Object.fromEntries(
          Object.entries(hostEnvironment).filter(([name]) =>
            /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE)$/i.test(
              name,
            ),
          ),
        )
      : {}),
    EMBEDDING_PROVIDER: "onnx_bge_m3",
    EMBEDDING_TRANSPORT: "resident",
    EMBEDDING_INDEX_ENABLED: "false",
    ONNX_MODEL_DIR: modelDir,
    ONNX_EP_PREFERENCE: "CPUExecutionProvider",
    ONNX_INTRA_OP_THREADS: "2",
    ONNX_ALLOW_SPINNING: "0",
    ONNX_MAX_SEQ_LEN: "2048",
    EMBEDDING_MAX_BATCH: "0",
    CEMBEDDING_REQUIRE_AUTH: "true",
    ...(offline ? { UV_OFFLINE: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" } : {}),
  };
}

async function runChild(
  platform: NodeJS.Platform,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  signal: AbortSignal,
): Promise<RunningChild> {
  signal.throwIfAborted();
  // Use the existing Windows worker/tree-kill primitive instead of a shell or cmd shim.
  const windows =
    platform === "win32"
      ? await Promise.all([import("../process/SpawnWorker.ts"), import("../process/windowsJob.ts")])
      : undefined;
  signal.throwIfAborted();
  const spawnOptions = { ...options, shell: false, windowsHide: true, detached: !windows };
  const child = windows
    ? windows[0].spawnPiped("uvx", args, spawnOptions)
    : NodeChildProcess.spawn("uvx", args, { ...spawnOptions, stdio: ["pipe", "pipe", "pipe"] });
  let exited = false;
  let stopping = false;
  let job: import("../process/windowsJob.ts").WindowsKillJob | undefined;
  const result = Promise.withResolvers<{ code: number | null; error: boolean }>();
  child.stdout?.on("error", () => {}).resume();
  child.stderr?.on("error", () => {}).resume();
  child.stdin?.on("error", () => {});
  const finish = (code: number | null, error: boolean) => {
    if (exited) return;
    exited = true;
    result.resolve({ code, error });
    signal.removeEventListener("abort", abort);
  };
  child.once("error", () => finish(null, true));
  child.once("exit", (code: number | null) => finish(code, false));
  const killGroup = (kind: NodeJS.Signals) => {
    try {
      if (windows) {
        if (job) job.stop();
        else child.kill(kind);
      } else if (child.pid && Number.isSafeInteger(child.pid) && child.pid > 1) {
        process.kill(-child.pid, kind);
      } else if (!exited) {
        child.kill(kind);
      }
    } catch {
      // A previously exited process may no longer have a group.
    }
  };
  child.once("spawn", () => {
    if (windows && child.pid) job = windows[1].windowsKillJob(child.pid, { killOnClose: true });
    // If a Windows spawn was blocked inside CreateProcess when stop was called,
    // close the late child/tree here too.
    if (stopping || signal.aborted) killGroup("SIGKILL");
  });
  let stoppingPromise: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (stoppingPromise) return stoppingPromise;
    stopping = true;
    stoppingPromise = (async () => {
      signal.removeEventListener("abort", abort);
      child.stdin?.end();
      if (!windows && !exited) killGroup("SIGTERM");
      // End the owned process group even if the uvx wrapper exits first.
      await Promise.race([result.promise, NodeTimersPromises.setTimeout(1_500)]);
      killGroup("SIGKILL");
      await Promise.race([result.promise, NodeTimersPromises.setTimeout(1_500)]);
    })();
    return stoppingPromise;
  }
  function abort() {
    void stop();
  }
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return {
    child,
    done: result.promise,
    exited: () => exited,
    releaseStartup: () => signal.removeEventListener("abort", abort),
    stop,
  };
}

function allowedDownload(url: URL): boolean {
  const host = url.hostname;
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    (host === "huggingface.co" ||
      host.endsWith(".huggingface.co") ||
      host === "hf.co" ||
      host.endsWith(".hf.co") ||
      host === "xethub.hf.co" ||
      host.endsWith(".xethub.hf.co"))
  );
}

async function downloadModelFile(
  file: (typeof MODEL_FILES)[number],
  path: string,
  signal: AbortSignal,
  progress: (bytes: number) => void,
) {
  let url = new URL(
    `https://huggingface.co/${MODEL_REPOSITORY}/resolve/${MODEL_REVISION}/${file.path}`,
  );
  let response: Response | undefined;
  for (let redirect = 0; redirect < 6; redirect++) {
    signal.throwIfAborted();
    if (!allowedDownload(url)) throw new Error("Unexpected model download host.");
    // oxlint-disable-next-line effecttsgo/global-fetch -- Promise-based OS sidecar downloader owns this streamed response and its cancellation; redirects and pinned-byte hashing are handled explicitly below.
    response = await fetch(url, { signal, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("Model download redirect was incomplete.");
      url = new URL(location, url);
      response = undefined;
      continue;
    }
    break;
  }
  if (!response?.ok || !response.body) throw new Error("Model download failed.");
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) !== file.size) {
    await response.body.cancel();
    throw new Error("Model download has an unexpected size.");
  }
  const handle = await NodeFSP.open(path, "wx", 0o600);
  const hash = NodeCrypto.createHash("sha256");
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      signal.throwIfAborted();
      bytes += chunk.value.byteLength;
      if (bytes > file.size) throw new Error("Model download exceeded its pinned size.");
      hash.update(chunk.value);
      await handle.writeFile(chunk.value);
      progress(bytes);
    }
    if (bytes !== file.size || hash.digest("hex") !== file.sha256)
      throw new Error("Model download integrity verification failed.");
    await handle.sync();
  } finally {
    await reader.cancel().catch(() => {});
    await handle.close();
  }
}

async function modelReady(
  directory: string,
  signal?: AbortSignal,
  verify = false,
): Promise<boolean> {
  for (const file of MODEL_FILES) {
    try {
      signal?.throwIfAborted();
      const path = NodePath.join(directory, file.name);
      const stat = await NodeFSP.lstat(path);
      if (!stat.isFile() || stat.size !== file.size) return false;
      if (verify) {
        const hash = NodeCrypto.createHash("sha256");
        const stream = NodeFS.createReadStream(path, signal ? { signal } : {});
        for await (const chunk of stream) hash.update(chunk as Buffer);
        if (hash.digest("hex") !== file.sha256) return false;
      }
    } catch {
      if (signal?.aborted) throw abortError();
      return false;
    }
  }
  return true;
}

function sameSecret(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
}

// CEmbedding's official resident connection proof v1, see its vendored
// service_proof.py. A proof is required on the same socket that receives data.
export function proofAnswer(token: string, nonce: Buffer, port: number): string {
  const key = NodeCrypto.createHmac("sha256", token).update("cpersona-proof-key-v1").digest();
  const fields = [Buffer.from("cpersona-service-proof-v1"), nonce, Buffer.from(String(port))];
  const framed = fields.flatMap((field) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(field.length);
    return [size, field];
  });
  return NodeCrypto.createHmac("sha256", key).update(Buffer.concat(framed)).digest("hex");
}

type Reply = { readonly status: number; readonly body: Buffer; readonly socket: NodeNet.Socket };

function requestBuffer(
  agent: NodeHttp.Agent,
  port: number,
  method: "GET" | "POST",
  path: string,
  body: Buffer | undefined,
  signal: AbortSignal,
  maxBytes: number,
  contentType: string,
  authenticated?: { readonly socket: NodeNet.Socket; readonly token: string },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.request(
      {
        agent,
        hostname: LOOPBACK,
        port,
        method,
        path,
        signal,
        headers: body ? { "Content-Type": contentType, "Content-Length": body.length } : {},
      },
      (response) => {
        const parts: Buffer[] = [];
        let bytes = 0;
        response.on("data", (part: Buffer) => {
          bytes += part.length;
          if (bytes > maxBytes) {
            response.destroy(new Error("Embedding response exceeded its size limit."));
            return;
          }
          parts.push(part);
        });
        response.once("error", reject);
        response.once("end", () => {
          if (!request.socket) return reject(new Error("Embedding socket unavailable."));
          resolve({
            status: response.statusCode ?? 502,
            body: Buffer.concat(parts),
            socket: request.socket,
          });
        });
      },
    );
    request.once("error", reject);
    request.once("socket", (socket: NodeNet.Socket) => {
      if (authenticated) {
        // The server closed the proven connection or the agent allocated another.
        // Never send either the bearer token or the user's text on that socket.
        if (socket !== authenticated.socket) {
          request.destroy(new Error("Embedding backend changed connection."));
          return;
        }
        request.setHeader("Authorization", `Bearer ${authenticated.token}`);
      }
      request.end(body);
    });
  });
}

export async function requestProvenBackend(
  record: ResidentRecord,
  method: "GET" | "POST",
  path: "/embed" | "/count_tokens" | "/capabilities" | "/api/v1/stop",
  body: Buffer | undefined,
  signal: AbortSignal,
): Promise<{ status: number; body: Buffer }> {
  const agent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  try {
    const nonce = NodeCrypto.randomBytes(32);
    const proof = await requestBuffer(
      agent,
      record.port,
      "POST",
      "/api/v1/proof",
      nonce,
      AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      64,
      "application/octet-stream",
    );
    if (
      proof.status !== 200 ||
      !sameSecret(proof.body.toString("ascii"), proofAnswer(record.token, nonce, record.port))
    )
      throw new Error("Local embedding backend could not be authenticated.");
    const reply = await requestBuffer(
      agent,
      record.port,
      method,
      path,
      body,
      signal,
      MAX_RESPONSE_BYTES,
      "application/json",
      { socket: proof.socket, token: record.token },
    );
    return { status: reply.status, body: reply.body };
  } finally {
    agent.destroy();
  }
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid response.");
  return value as Record<string, unknown>;
}

async function readRequestBody(request: NodeHttp.IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array);
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw new Error("Embedding request exceeded its size limit.");
    parts.push(chunk);
  }
  const value = jsonObject(JSON.parse(Buffer.concat(parts).toString("utf8")));
  const texts = value.texts;
  if (
    !Array.isArray(texts) ||
    texts.length === 0 ||
    texts.length > 64 ||
    texts.some((text) => typeof text !== "string" || text.length > 16_000) ||
    texts.reduce<number>((total, text) => total + (typeof text === "string" ? text.length : 0), 0) >
      256_000
  )
    throw new Error("Invalid embedding input.");
  if (value.token_info !== undefined && typeof value.token_info !== "boolean")
    throw new Error("Invalid token report option.");
  return Buffer.from(
    JSON.stringify({
      texts,
      ...(value.token_info !== undefined ? { token_info: value.token_info } : {}),
    }),
  );
}

/** CPersona 2.6.19 does not send bearer auth in HTTP mode. Its httpx client
 * supplies HTTP Basic credentials from URL userinfo, which it redacts in
 * logs. Translate only authenticated loopback requests to CEmbedding's
 * proof-verified bearer API, without exposing a proxy for arbitrary URLs.
 */
export async function createEmbeddingBridge(record: ResidentRecord): Promise<Bridge> {
  const password = NodeCrypto.randomBytes(32).toString("hex");
  const basic = `Basic ${Buffer.from(`agent-desk:${password}`).toString("base64")}`;
  const controller = new AbortController();
  let port = 0;
  let active = 0;
  function reply(response: NodeHttp.ServerResponse, status: number, body: Buffer | string) {
    if (response.destroyed) return;
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(body);
  }
  async function handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    if (request.headers.host !== `${LOOPBACK}:${port}` || request.headers.origin !== undefined) {
      reply(response, 403, '{"error":"Forbidden"}');
      request.resume();
      return;
    }
    if (!sameSecret(request.headers.authorization ?? "", basic)) {
      reply(response, 401, '{"error":"Unauthorized"}');
      request.resume();
      return;
    }
    const path = request.url;
    const method = request.method;
    if (!(
      (method === "GET" && path === "/capabilities") ||
      (method === "POST" && (path === "/embed" || path === "/count_tokens"))
    )) {
      reply(response, 404, '{"error":"Not found"}');
      request.resume();
      return;
    }
    if (active >= MAX_IN_FLIGHT) {
      reply(response, 429, '{"error":"Local embedding is busy"}');
      request.resume();
      return;
    }
    if (Number(request.headers["content-length"] ?? 0) > MAX_REQUEST_BYTES) {
      reply(response, 413, '{"error":"Embedding request too large"}');
      request.resume();
      return;
    }
    active++;
    const requestAbort = new AbortController();
    const cancel = () => requestAbort.abort();
    response.once("close", cancel);
    try {
      let body: Buffer | undefined;
      if (method === "POST") {
        try {
          body = await readRequestBody(request);
        } catch {
          reply(response, 400, '{"error":"Invalid embedding request"}');
          return;
        }
      }
      const backend = await requestProvenBackend(
        record,
        method,
        path,
        body,
        AbortSignal.any([
          controller.signal,
          requestAbort.signal,
          AbortSignal.timeout(REQUEST_TIMEOUT),
        ]),
      );
      if (backend.status !== 200) {
        reply(
          response,
          backend.status >= 400 && backend.status < 600 ? backend.status : 502,
          '{"error":"Local embedding request failed"}',
        );
        return;
      }
      reply(response, 200, backend.body);
    } catch {
      reply(response, 503, '{"error":"Local embedding unavailable"}');
    } finally {
      active--;
      response.removeListener("close", cancel);
    }
  }
  const server = NodeHttp.createServer(
    {
      headersTimeout: 5_000,
      requestTimeout: 10_000,
      keepAliveTimeout: 1_000,
      maxHeaderSize: 8_192,
    },
    (request, response) => {
      void handle(request, response).catch(() =>
        reply(response, 503, '{"error":"Local embedding unavailable"}'),
      );
    },
  );
  server.maxConnections = 16;
  server.on("error", () => controller.abort());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not bind the local embedding bridge.");
  }
  port = address.port;
  let closed = false;
  return {
    connection: { url: `http://agent-desk:${password}@${LOOPBACK}:${port}/embed` },
    stop: async () => {
      if (closed) return;
      closed = true;
      controller.abort();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function readResidentRecord(home: string): Promise<ResidentRecord | undefined> {
  try {
    const path = NodePath.join(home, ".cembedding", "service.json");
    const stat = await NodeFSP.lstat(path);
    if (!stat.isFile() || stat.size > 4_096) return undefined;
    const value = jsonObject(JSON.parse(await NodeFSP.readFile(path, "utf8")));
    if (
      value.version !== CEMBEDDING_VERSION ||
      value.proof !== 1 ||
      value.api !== 1 ||
      typeof value.port !== "number" ||
      !Number.isInteger(value.port) ||
      value.port < 1 ||
      value.port > 65535 ||
      typeof value.token !== "string" ||
      !/^[a-zA-Z0-9_-]{32,128}$/.test(value.token)
    )
      return undefined;
    return { port: value.port, token: value.token };
  } catch {
    return undefined;
  }
}

async function verifyBackend(record: ResidentRecord, signal: AbortSignal): Promise<void> {
  const capability = await requestProvenBackend(record, "GET", "/capabilities", undefined, signal);
  if (capability.status !== 200) throw new Error("Local model capability check failed.");
  const info = jsonObject(JSON.parse(capability.body.toString("utf8")));
  const identity = jsonObject(info.identity);
  const digests = jsonObject(identity.digests);
  if (
    identity.provider !== "onnx_bge_m3" ||
    identity.model !== "bge-m3" ||
    identity.dimensions !== 1024 ||
    identity.normalized !== true ||
    typeof info.fingerprint !== "string" ||
    !/^1:[0-9a-f]{64}$/.test(info.fingerprint) ||
    digests.graph !== MODEL_FILES[0].sha256 ||
    digests.tokenizer !== MODEL_FILES[1].sha256
  )
    throw new Error("Unexpected local embedding model identity.");
  const warm = await requestProvenBackend(
    record,
    "POST",
    "/embed",
    Buffer.from(JSON.stringify({ texts: ["Agent Desk local embedding readiness"] })),
    signal,
  );
  if (warm.status !== 200) throw new Error("Local embedding test failed.");
  const payload = jsonObject(JSON.parse(warm.body.toString("utf8")));
  const vectors = payload.embeddings;
  if (
    payload.dimensions !== 1024 ||
    !Array.isArray(vectors) ||
    vectors.length !== 1 ||
    !Array.isArray(vectors[0]) ||
    vectors[0].length !== 1024 ||
    vectors[0].some((value: unknown) => typeof value !== "number" || !Number.isFinite(value))
  )
    throw new Error("Local embedding test returned an invalid vector.");
  const squaredNorm = (vectors[0] as number[]).reduce((sum, value) => sum + value * value, 0);
  if (Math.abs(squaredNorm - 1) > 0.02) throw new Error("Local embedding was not normalized.");
}

export function createEmbeddingManager(
  stateDir: string,
  platform: NodeJS.Platform,
  hostEnvironment: NodeJS.ProcessEnv,
): EmbeddingManager {
  const directory = NodePath.resolve(stateDir, "agent-desk-memory", "embedding");
  const modelDir = NodePath.join(directory, "bge-m3-int8");
  const marker = NodePath.join(directory, "installed.json");
  let operation: Operation | undefined;
  let backend: Backend | undefined;
  let stopping: Promise<void> | undefined;
  let detail: string | null = null;
  let failure: string | null = null;
  let retryAfter = 0;

  async function installed(): Promise<boolean> {
    try {
      return (
        (await NodeFSP.readFile(marker, "utf8")) === INSTALL_MARKER && (await modelReady(modelDir))
      );
    } catch {
      return false;
    }
  }

  async function status(): Promise<EmbeddingStatus> {
    const ready = await installed();
    const phase: EmbeddingStatus["phase"] = stopping
      ? "stopping"
      : operation?.kind === "setup"
        ? "installing"
        : operation
          ? "starting"
          : backend && !backend.process.exited()
            ? "ready"
            : failure
              ? "error"
              : ready
                ? "installed"
                : "not-installed";
    return {
      phase,
      installed: ready,
      version: CEMBEDDING_VERSION,
      model: "bge-m3",
      dimensions: 1024,
      detail: failure ?? detail,
    };
  }

  async function stopBackend(value: Backend) {
    await value.bridge.stop();
    try {
      if (!value.process.exited()) {
        await requestProvenBackend(
          value.record,
          "POST",
          "/api/v1/stop",
          undefined,
          AbortSignal.timeout(2_000),
        );
        await Promise.race([value.process.done, NodeTimersPromises.setTimeout(2_000)]);
      }
    } catch {
      // The controlled process/tree is still stopped below.
    }
    await value.process.stop();
    await NodeFSP.rm(value.home, { recursive: true, force: true }).catch(() => {});
  }

  async function launch(signal: AbortSignal): Promise<EmbeddingConnection> {
    if (!(await installed()) || !(await modelReady(modelDir, signal, true)))
      throw new Error("Set up local BGE-M3 embeddings before starting them.");
    detail = "Starting local CPU embedding service.";
    const home = await NodeFSP.mkdtemp(NodePath.join(directory, "run-"));
    let child: RunningChild | undefined;
    let bridge: Backend["bridge"] | undefined;
    let launched = false;
    try {
      child = await runChild(
        platform,
        embeddingArguments(platform, true, "cembedding"),
        {
          cwd: directory,
          env: embeddingEnvironment(directory, home, modelDir, true, hostEnvironment),
        },
        signal,
      );
      let record: ResidentRecord | undefined;
      while (!record) {
        signal.throwIfAborted();
        if (child.exited()) throw new Error("Local embedding process exited during startup.");
        record = await readResidentRecord(home);
        if (!record) await NodeTimersPromises.setTimeout(200, undefined, { signal });
      }
      detail = "Checking local model and vector dimensions.";
      await verifyBackend(record, signal);
      signal.throwIfAborted();
      bridge = await createEmbeddingBridge(record);
      signal.throwIfAborted();
      if (child.exited()) throw new Error("Local embedding process exited during startup.");
      const owned: Backend = { home, process: child, record, bridge };
      child.releaseStartup();
      backend = owned;
      launched = true;
      detail = null;
      retryAfter = 0;
      void child.done
        .then(async (outcome) => {
          if (backend !== owned) return;
          backend = undefined;
          if (!stopping && (outcome.error || outcome.code !== 0)) {
            failure = "Local embedding stopped unexpectedly. Retry or run setup again.";
            retryAfter = NodePerfHooks.performance.now() + RETRY_DELAY;
          }
          // Resident service can exit normally after 30 minutes of inactivity.
          await stopBackend(owned);
        })
        .catch(() => {});
      return bridge.connection;
    } finally {
      if (!launched) {
        await bridge?.stop();
        await child?.stop();
        await NodeFSP.rm(home, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function install(signal: AbortSignal) {
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    detail = "Installing the pinned local embedding runtime.";
    const home = await NodeFSP.mkdtemp(NodePath.join(directory, "setup-"));
    let child: RunningChild | undefined;
    try {
      // The upstream command's --help exits without loading or downloading a model;
      // uvx resolves the pinned package/Python once, before large model downloads.
      child = await runChild(
        platform,
        embeddingArguments(platform, false, "cembedding-download-model"),
        {
          cwd: directory,
          env: embeddingEnvironment(directory, home, modelDir, false, hostEnvironment),
        },
        signal,
      );
      const result = await waitFor(child.done, signal);
      signal.throwIfAborted();
      if (result.error || result.code !== 0)
        throw new Error(
          "Could not install the local embedding runtime. Check uvx and Python availability.",
        );
    } finally {
      await child?.stop();
      await NodeFSP.rm(home, { recursive: true, force: true }).catch(() => {});
    }
    if (!(await modelReady(modelDir, signal, true))) {
      const temporary = await NodeFSP.mkdtemp(NodePath.join(directory, "download-"));
      try {
        const total = MODEL_FILES.reduce((sum, file) => sum + file.size, 0);
        let completed = 0;
        for (const file of MODEL_FILES) {
          await downloadModelFile(file, NodePath.join(temporary, file.name), signal, (bytes) => {
            detail = `Downloading and verifying BGE-M3: ${Math.floor((100 * (completed + bytes)) / total)}%.`;
          });
          completed += file.size;
        }
        signal.throwIfAborted();
        // Only the private, versioned model directory is replaced, after the new
        // download has passed all three pinned hash checks.
        await NodeFSP.rm(modelDir, { recursive: true, force: true });
        await NodeFSP.rename(temporary, modelDir);
      } finally {
        await NodeFSP.rm(temporary, { recursive: true, force: true }).catch(() => {});
      }
    }
    const temporary = NodePath.join(
      directory,
      `installed-${NodeCrypto.randomBytes(8).toString("hex")}.json`,
    );
    try {
      await NodeFSP.writeFile(temporary, INSTALL_MARKER, { flag: "wx", mode: 0o600 });
      signal.throwIfAborted();
      await NodeFSP.rename(temporary, marker);
    } finally {
      await NodeFSP.rm(temporary, { force: true }).catch(() => {});
    }
  }

  function begin(kind: "setup" | "start", external?: AbortSignal): Promise<EmbeddingConnection> {
    if (stopping || external?.aborted) return Promise.reject(abortError());
    if (backend && !backend.process.exited()) return Promise.resolve(backend.bridge.connection);
    if (operation) {
      if (kind === "start" && operation.kind === "setup")
        return Promise.reject(new Error("Local embedding installation is in progress."));
      if (kind === "setup" && operation.kind === "start")
        return Promise.reject(new Error("Local embedding startup is in progress."));
      return external ? waitFor(operation.promise, external) : operation.promise;
    }
    if (kind === "start" && NodePerfHooks.performance.now() < retryAfter)
      return Promise.reject(new Error("Local embedding restart is cooling down."));
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(kind === "setup" ? INSTALL_TIMEOUT : START_TIMEOUT);
    const signal = AbortSignal.any([controller.signal, timeout, ...(external ? [external] : [])]);
    failure = null;
    detail =
      kind === "setup" ? "Preparing local embedding setup." : "Checking local model installation.";
    // Deferring until the slot is assigned prevents a synchronous rejection
    // from leaving a stale operation in the manager.
    const promise = Promise.resolve().then(async () => {
      try {
        if (kind === "setup") await install(signal);
        signal.throwIfAborted();
        return await launch(AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT)]));
      } catch (error) {
        if (!controller.signal.aborted) {
          failure = signal.aborted
            ? "Local embedding operation timed out or was cancelled."
            : error instanceof Error &&
                (error.message.startsWith("Set up local") ||
                  error.message.startsWith("Could not install"))
              ? error.message
              : "Local embedding unavailable. Check setup or retry.";
          retryAfter = NodePerfHooks.performance.now() + RETRY_DELAY;
        }
        throw new Error(failure ?? "Local embedding operation cancelled.", { cause: error });
      } finally {
        if (operation?.controller === controller) operation = undefined;
        detail = null;
      }
    });
    operation = { kind, controller, promise };
    return promise;
  }

  return {
    setup: async (signal) => {
      await begin("setup", signal);
      return status();
    },
    start: (signal) => begin("start", signal),
    status,
    stop: () => {
      if (stopping) return stopping;
      // Snapshot before awaiting; abort cancels downloads, setup children and
      // pending startup. Later completion cannot install a live backend.
      const pending = operation;
      pending?.controller.abort();
      const owned = backend;
      backend = undefined;
      failure = null;
      detail = null;
      retryAfter = 0;
      stopping = Promise.resolve().then(async () => {
        try {
          if (owned) await stopBackend(owned);
          await pending?.promise.catch(() => {});
          if (backend) {
            const late = backend;
            backend = undefined;
            await stopBackend(late);
          }
        } finally {
          stopping = undefined;
        }
      });
      return stopping;
    },
  };
}
