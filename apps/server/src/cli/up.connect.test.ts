import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { UpConnectHooks, upCommand } from "./up.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "Agent Desk Connect policy",
  (it) => {
    it.effect.each([
      { label: "hosted configuration absent", configured: false },
      { label: "hosted configuration present", configured: true },
    ])("rejects --connect without side effects: $label", ({ configured }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "agent-desk-up-connect-" });
        const serviceEnv = `${baseDir}/service.env`;
        yield* fs.writeFileString(serviceEnv, "T3CODE_LAN=false\n");
        const operations: Array<string> = [];
        const bootService = BootService.BootService.of({
          status: Effect.succeed({
            supported: true,
            installed: true,
            current: true,
            unitPath: `${baseDir}/agent-desk.service`,
            logPath: `${baseDir}/boot-service.log`,
          }),
          withStopped: (operation) =>
            Effect.sync(() => operations.push("stop")).pipe(Effect.andThen(operation)),
          restart: Effect.sync(() => {
            operations.push("restart");
            return "restarted" as const;
          }),
          install: () =>
            Effect.sync(() => {
              operations.push("install");
              return {
                program: ["t3"],
                baseDir,
                unitPath: `${baseDir}/agent-desk.service`,
                logPath: `${baseDir}/boot-service.log`,
              };
            }),
          uninstall: Effect.sync(() => {
            operations.push("uninstall");
            return true;
          }),
        });

        const hooks = yield* UpConnectHooks;
        const command = Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--connect",
        ]);
        const exit = yield* command.pipe(
          Effect.provideService(BootService.BootService, bootService),
          Effect.provideService(
            UpConnectHooks,
            configured
              ? {
                  hasCloudPublicConfig: true,
                  linkEnvironmentForConnect: () =>
                    Effect.sync(() => {
                      operations.push("link");
                      return { identity: "agent-desk@example.test" } as const;
                    }),
                  disconnectCloud: () =>
                    Effect.sync(() => {
                      operations.push("unlink");
                      return { status: "succeeded" } as const;
                    }),
                }
              : hooks,
          ),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
              FetchHttpClient.layer,
            ),
          ),
          Effect.exit,
        );

        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(Cause.pretty(exit.cause)).toContain(
            configured
              ? "Agent Desk's policy does not allow T3 Connect"
              : "T3 Connect is unavailable in this build.",
          );
        }
        expect(operations).toEqual([]);
        expect(yield* fs.readFileString(serviceEnv)).toBe("T3CODE_LAN=false\n");
      }),
    );
  },
);
