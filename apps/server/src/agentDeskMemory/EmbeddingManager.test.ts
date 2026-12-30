// oxlint-disable effecttsgo/node-builtin-import -- exercise the local network boundary with real sockets.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, it } from "vite-plus/test";
import {
  createEmbeddingBridge,
  createEmbeddingManager,
  embeddingArguments,
  embeddingEnvironment,
  proofAnswer,
  requestProvenBackend,
} from "./EmbeddingManager.ts";

function bytes(request: NodeHttp.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("end", () => resolve(Buffer.concat(chunks)));
    request.once("error", reject);
  });
}

async function fakeResident(token: string, closeAfterProof = false) {
  let port = 0;
  let sensitiveRequests = 0;
  const provenSockets = new Set<NodeHttp.IncomingMessage["socket"]>();
  const server = NodeHttp.createServer((request, response) => {
    void (async () => {
      if (request.url === "/api/v1/proof") {
        NodeAssert.equal(request.headers.authorization, undefined);
        const nonce = await bytes(request);
        NodeAssert.equal(nonce.length, 32);
        provenSockets.add(request.socket);
        const answer = proofAnswer(token, nonce, port);
        response.writeHead(200, {
          "Content-Length": Buffer.byteLength(answer),
          ...(closeAfterProof ? { Connection: "close" } : {}),
        });
        response.end(answer);
        return;
      }
      sensitiveRequests++;
      NodeAssert.equal(provenSockets.has(request.socket), true);
      NodeAssert.equal(request.headers.authorization, `Bearer ${token}`);
      const body = await bytes(request);
      const payload = JSON.stringify(
        request.method === "POST" ? JSON.parse(body.toString("utf8")) : { ok: true },
      );
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(payload);
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  NodeAssert.ok(address && typeof address !== "string");
  port = address.port;
  return {
    record: { port, token },
    sensitiveRequests: () => sensitiveRequests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function request(
  url: URL,
  method: "GET" | "POST",
  body?: string,
  headers?: NodeHttp.OutgoingHttpHeaders,
) {
  return new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
    const req = NodeHttp.request(url, { method, headers }, (response) => {
      void bytes(response).then(
        (body) => resolve({ status: response.statusCode ?? 0, body }),
        reject,
      );
    });
    req.once("error", reject);
    req.end(body);
  });
}

describe("Agent Desk's managed embedding runtime", () => {
  it("pins the explicit local install and uses offline, CPU-only, bounded runtime options", () => {
    const install = embeddingArguments("win32", false, "cembedding-download-model");
    const runtime = embeddingArguments("win32", true, "cembedding");
    NodeAssert.ok(install.includes("cembedding[onnx]==0.10.1"));
    NodeAssert.ok(runtime.includes("onnxruntime==1.32.0"));
    NodeAssert.ok(runtime.includes("msvc-runtime==14.51.36231"));
    NodeAssert.ok(runtime.includes("--offline"));
    NodeAssert.ok(runtime.includes("--no-python-downloads"));
    NodeAssert.ok(
      !embeddingArguments("linux", true, "cembedding").includes("msvc-runtime==14.51.36231"),
    );
    const env = embeddingEnvironment("/state/embedding", "/isolated", "/models/bge", true, {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "never",
      HTTPS_PROXY: "https://example.com",
    });
    NodeAssert.equal(env.EMBEDDING_TRANSPORT, "resident");
    NodeAssert.equal(env.EMBEDDING_PROVIDER, "onnx_bge_m3");
    NodeAssert.equal(env.HOME, "/isolated");
    NodeAssert.equal(env.USERPROFILE, "/isolated");
    NodeAssert.equal(env.ONNX_EP_PREFERENCE, "CPUExecutionProvider");
    NodeAssert.equal(env.ONNX_INTRA_OP_THREADS, "2");
    NodeAssert.equal(env.ONNX_ALLOW_SPINNING, "0");
    NodeAssert.equal(env.ORT_DISABLE_TELEMETRY, "1");
    NodeAssert.equal(env.HF_HUB_OFFLINE, "1");
    NodeAssert.equal(env.EMBEDDING_INDEX_ENABLED, "false");
    NodeAssert.equal(env.OPENAI_API_KEY, undefined);
    NodeAssert.equal(env.HTTPS_PROXY, undefined);
    NodeAssert.equal(
      embeddingEnvironment("/state/embedding", "/isolated", "/models/bge", false, {
        HTTPS_PROXY: "https://proxy.example.com",
        OPENAI_API_KEY: "never",
      }).HTTPS_PROXY,
      "https://proxy.example.com",
    );
    NodeAssert.ok(install.includes("--help"));
  });

  it("does not create files or install on ordinary startup when the model is missing", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "embedding-test-"));
    try {
      const manager = createEmbeddingManager(dir, "linux", {});
      NodeAssert.equal((await manager.status()).phase, "not-installed");
      await NodeAssert.rejects(manager.start(), /Set up local/);
      NodeAssert.equal((await manager.status()).phase, "error");
      await manager.stop();
      NodeAssert.equal((await manager.status()).phase, "not-installed");
      NodeAssert.deepEqual(await NodeFSP.readdir(dir), []);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("stops a pending startup without leaving a stale error or resurrecting the service", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "embedding-stop-"));
    try {
      const manager = createEmbeddingManager(dir, "linux", {});
      const starting = manager.start();
      const rejected = NodeAssert.rejects(starting);
      await manager.stop();
      await rejected;
      NodeAssert.deepEqual(await manager.status(), {
        phase: "not-installed",
        installed: false,
        version: "0.10.1",
        model: "bge-m3",
        dimensions: 1024,
        detail: null,
      });
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Agent Desk embedding bridge", () => {
  it("passes a proven authenticated request on the same socket only", async () => {
    const fake = await fakeResident("fake-test-secret");
    try {
      const response = await requestProvenBackend(
        fake.record,
        "POST",
        "/embed",
        Buffer.from(JSON.stringify({ texts: ["日本語のテスト"] })),
        AbortSignal.timeout(5_000),
      );
      NodeAssert.equal(response.status, 200);
      NodeAssert.deepEqual(JSON.parse(response.body.toString("utf8")), {
        texts: ["日本語のテスト"],
      });
      NodeAssert.equal(fake.sensitiveRequests(), 1);
    } finally {
      await fake.stop();
    }
  });

  it("does not send the token or user text if the proven socket closes", async () => {
    const fake = await fakeResident("fake-test-secret", true);
    try {
      await NodeAssert.rejects(
        requestProvenBackend(
          fake.record,
          "POST",
          "/embed",
          Buffer.from('{"texts":["private"]}'),
          AbortSignal.timeout(5_000),
        ),
      );
      NodeAssert.equal(fake.sensitiveRequests(), 0);
    } finally {
      await fake.stop();
    }
  });

  it("rejects the wrong proof and never forwards the credential or user text", async () => {
    const fake = await fakeResident("actual-test-secret");
    try {
      await NodeAssert.rejects(
        requestProvenBackend(
          { ...fake.record, token: "wrong" },
          "POST",
          "/embed",
          Buffer.from('{"texts":["private"]}'),
          AbortSignal.timeout(5_000),
        ),
        /authenticated/,
      );
      NodeAssert.equal(fake.sensitiveRequests(), 0);
    } finally {
      await fake.stop();
    }
  });

  it("only forwards authorized local routes; blocks browsers, arbitrary paths and oversized input", async () => {
    const fake = await fakeResident("fake-test-secret");
    const bridge = await createEmbeddingBridge(fake.record);
    try {
      const url = new URL(bridge.connection.url);
      const anonymous = new URL(url);
      anonymous.username = "";
      anonymous.password = "";
      NodeAssert.equal((await request(anonymous, "POST", '{"texts":["local"]}')).status, 401);
      NodeAssert.equal(
        (await request(url, "POST", '{"texts":["local"]}', { Origin: "https://example.com" }))
          .status,
        403,
      );
      NodeAssert.equal(
        (await request(url, "POST", '{"texts":["local"]}', { Host: "example.com" })).status,
        403,
      );
      const invalidPath = new URL(url);
      invalidPath.pathname = "/api/v1/stop";
      NodeAssert.equal((await request(invalidPath, "POST")).status, 404);
      NodeAssert.equal(
        (await request(url, "POST", '{"texts":["x"]}', { "Content-Length": 2000000 })).status,
        413,
      );
      NodeAssert.equal(
        (
          await request(
            url,
            "POST",
            JSON.stringify({ texts: Array.from({ length: 65 }, () => "x") }),
          )
        ).status,
        400,
      );
      NodeAssert.equal(fake.sensitiveRequests(), 0);
      const result = await request(url, "POST", '{"texts":["日本語"],"token_info":true}', {
        "Content-Type": "application/json",
      });
      NodeAssert.equal(result.status, 200);
      NodeAssert.deepEqual(JSON.parse(result.body.toString("utf8")), {
        texts: ["日本語"],
        token_info: true,
      });
      const capabilities = new URL(url);
      capabilities.pathname = "/capabilities";
      NodeAssert.equal((await request(capabilities, "GET")).status, 200);
      const tokens = new URL(url);
      tokens.pathname = "/count_tokens";
      NodeAssert.equal((await request(tokens, "POST", '{"texts":["日本語"]}')).status, 200);
      NodeAssert.equal(fake.sensitiveRequests(), 3);
    } finally {
      await bridge.stop();
      await fake.stop();
    }
  });
});
