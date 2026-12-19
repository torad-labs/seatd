import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { argvFor, inScene, PLAN, SCOPE, SEAT, until } from "./_pipe-scene.ts";
import { wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION } from "./_pipe-turn-scene.ts";
import { RECONNECT_MS } from "./pipe-registration.service.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * Regression tests for shutdown races during stdout draining:
 * 1. A reconnect cancelled by child exit must not mark `isRefused` and suppress the final exit report to a healthy daemon.
 * 2. Turning off `pipeInput` must run before blocked stdout draining finishes, closing the poll before exit reporting.
 */

const BLOCKED_LINE = '{"type":"assistant","state":"draining"}';
const STILL_HELD: JsonValue = { ok: true, result: { seat: SEAT } };
const EXIT_CODE = 2;
const SHUTDOWN_SETTLE_MS = 20;

test("still reports exit code 2 when the child exits during a reconnect delay while stdout drains", async () => {
  await inScene({}, async ({ daemon, host, deps }) => {
    wireHost(host);
    const bridge = pipeBindings.process.desktop;
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge });
    const inReconnectSleep = Promise.withResolvers<void>();
    const releaseReconnectSleep = Promise.withResolvers<void>();
    const reconnectSleepDone = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const running = runPipe(argvFor(daemon.root), {
      ...desktop.deps,
      sleep: async (ms: number): Promise<void> => {
        if (ms === RECONNECT_MS) {
          inReconnectSleep.resolve();
          await releaseReconnectSleep.promise;
          reconnectSleepDone.resolve();
          return;
        }
        await desktop.deps.sleep(ms);
      },
      desktop: {
        ...bridge,
        write: async (bytes: Uint8Array): Promise<void> => {
          await desktop.deps.desktop?.write(bytes);
          if (desktop.seen().at(-1) === BLOCKED_LINE) {
            return releaseWrite.promise;
          }
        },
      },
    });
    await until(() => daemon.reports().length === 1, "start report sent");
    const [child] = host.started;
    child?.moveTo(SCOPE);

    daemon.restart({ pipeSpawn: PLAN, identify: STILL_HELD, hasPipeSeatRename: true });
    await inReconnectSleep.promise;

    child?.say(BLOCKED_LINE);
    child?.end({ code: EXIT_CODE, signal: undefined });
    host.close();
    await until(() => !host.isReadingCaller(), "caller closed and child exited");

    releaseReconnectSleep.resolve();
    await reconnectSleepDone.promise;
    // Let keepRegistered finish its shutdown branch while stdout drain is still held open.
    await Bun.sleep(SHUTDOWN_SETTLE_MS);
    releaseWrite.resolve();

    expect(await running).toBe(EXIT_CODE);
    expect(daemon.reports().at(-1)).toMatchObject({ kind: "exited", code: EXIT_CODE });
  });
});

test("stops polling pipeInput before blocked stdout draining finishes, while reporting exit after drain", async () => {
  await inScene({ pipeInput: [] }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const bridge = pipeBindings.process.desktop;
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge });
    const releaseWrite = Promise.withResolvers<void>();
    const running = runPipe(argvFor(daemon.root), {
      ...desktop.deps,
      desktop: {
        ...bridge,
        write: async (bytes: Uint8Array): Promise<void> => {
          await desktop.deps.desktop?.write(bytes);
          if (desktop.seen().at(-1) === BLOCKED_LINE) {
            return releaseWrite.promise;
          }
        },
      },
    });
    await until(() => daemon.sent("pipeInput").length === 1 && daemon.hasHeldAsk(), "pipeInput poll open");
    const [child] = host.started;
    child?.moveTo(SCOPE);

    child?.say(BLOCKED_LINE);
    child?.end({ code: 0, signal: undefined });
    host.close();

    // Must close the held pipeInput socket BEFORE releaseWrite resolves!
    await until(() => !daemon.hasHeldAsk(), "pipeInput poll closed during blocked drain");
    expect(daemon.reports().some((event) => event.kind === "exited")).toBe(false);

    releaseWrite.resolve();
    expect(await running).toBe(0);
    expect(daemon.reports().at(-1)).toMatchObject({ kind: "exited", code: 0 });
  });
});
