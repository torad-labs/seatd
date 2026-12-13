import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { ACCEPTED, BOTH_TOKENS, launch, NEXT, PLAN, RESULT } from "./_pipe-meter-scene.ts";
import { argvFor, inScene, type Scene, until } from "./_pipe-scene.ts";
import { wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

async function drainLastResult(
  { host, daemon, deps }: Scene,
  duringDrain: () => void,
): Promise<{ isBlocked: boolean; hasFlushed: boolean; code: number }> {
  wireHost(host);
  const bridge = pipeBindings.process.desktop;
  const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge });
  const release = Promise.withResolvers<void>();
  const blocked = '{"type":"assistant"}';
  const running = runPipe(argvFor(daemon.root), {
    ...desktop.deps,
    desktop: {
      ...bridge,
      write: async (bytes: Uint8Array): Promise<void> => {
        await desktop.deps.desktop?.write(bytes);
        if (desktop.seen().at(-1) === blocked) {
          return release.promise;
        }
      },
    },
  });
  const latest = (): JsonObject | undefined => daemon.sent("fleetMeter").at(-1);
  await until(() => latest()?.results === 0, "accepted");
  const [child] = host.started;
  child?.say(RESULT);
  await until(() => latest()?.results === 1, "dollar baseline");
  child?.say(blocked);
  await until(() => latest()?.isTurnOpen === true, "new turn behind backpressure");
  child?.say(NEXT);
  child?.end({ code: 0, signal: undefined });
  host.close();
  await until(() => !host.isReadingCaller(), "caller closed");
  const isBlocked = !desktop.seen().includes(NEXT);
  duringDrain();
  release.resolve();
  const code = await running;
  return { isBlocked, hasFlushed: desktop.seen().includes(NEXT), code };
}

test("the last child result behind blocked Desktop output reaches the registered daemon before exit", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { daemon } = scene;
    expect(await drainLastResult(scene, () => undefined)).toEqual({
      isBlocked: true,
      hasFlushed: true,
      code: 0,
    });
    expect(daemon.sent("fleetMeter").at(-1)).toMatchObject({
      results: 2,
      tokens: BOTH_TOKENS,
      costUsd: 1,
      isTurnOpen: false,
    });
    expect(daemon.requests("fleetMeter").at(-1)?.connection).toBe(
      daemon.requests("pipeReport").at(-1)?.connection,
    );
    expect(daemon.reports().at(-1)?.kind).toBe("exited");
  });
});

test("a daemon replacing the registered one during stdout drain receives no stale snapshot", async () => {
  const script = { pipeSpawn: PLAN, fleetMeter: ACCEPTED };
  await inScene(script, async (scene) => {
    const { daemon } = scene;
    expect(await drainLastResult(scene, () => daemon.restart(script))).toEqual({
      isBlocked: true,
      hasFlushed: true,
      code: 0,
    });
    expect(daemon.sent("fleetMeter").at(-1)?.results).toBe(1);
    expect(daemon.sent("pipeSpawn")).toHaveLength(1);
  });
});

test("a fast exit queues the final meter between start and exit on the same unanswered connection", async () => {
  await inScene({ pipeSpawn: PLAN, shouldHoldReports: true, fleetMeter: "never" }, async (scene) => {
    const { daemon, host } = scene;
    const { finish, latest, seen } = launch(scene);
    await until(() => daemon.reports()[0]?.kind === "started", "start report");
    host.started[0]?.say(RESULT);
    await until(() => seen().includes(RESULT), "final result");
    expect(await finish()).toBe(0);
    expect(daemon.reports().map((event) => event.kind)).toEqual(["started", "exited"]);
    expect(latest()).toMatchObject({ results: 1, isTurnOpen: false });
    expect(daemon.requests("fleetMeter").at(-1)?.connection).toBe(
      daemon.requests("pipeReport")[0]?.connection,
    );
  });
});

test("a held meter reply does not block the final snapshot or hold the launcher past its exit deadline", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: "never" }, async (scene) => {
    const { finish, latest } = launch(scene);
    await until(() => latest()?.results === 0, "held initial snapshot");
    scene.host.started[0]?.say(RESULT);
    expect(await finish()).toBe(0);
    expect(latest()?.results).toBe(1);
    expect(scene.daemon.reports().at(-1)?.kind).toBe("exited");
  });
});
