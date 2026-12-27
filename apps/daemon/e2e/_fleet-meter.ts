import { readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { pipeReportArgumentsOf } from "@seatd/protocol/verb-pipe-seat";
import { readPipeReportResult, readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { Cleanups } from "./_cleanups.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";

const seat = "writer";
interface MeterScene {
  readonly daemon: BootedDaemon;
  readonly registration: JsonObject & { readonly pid: number; readonly token: string };
  sample(values: JsonObject): Promise<void>;
  task(args: JsonObject): Promise<JsonObject>;
}

function launchChild(cleanups: Cleanups): number {
  const child = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });
  cleanups.add(async () => {
    await child.stdin.end();
    await child.exited;
  });
  return child.pid;
}

async function meterScene(cleanups: Cleanups, booted?: BootedDaemon): Promise<MeterScene> {
  const daemon = booted ?? (await cleanups.startDaemon());
  const { host, home } = daemon;
  const { token } = unwrap(
    await host.call("pipeSpawn", {
      args: { seat, provider: "/bin/cat", workDir: home.dir, extraArgs: [] },
      read: readPipeSpawnResult,
    }),
  );
  if (booted === undefined) {
    cleanups.add(async () => {
      await host.call("pipeReport", {
        args: pipeReportArgumentsOf({ seat, token, event: { kind: "exited", code: 0, signal: undefined } }),
        read: readPipeReportResult,
      });
    });
  }
  const pid = launchChild(cleanups);
  unwrap(
    await host.call("pipeReport", {
      args: pipeReportArgumentsOf({ seat, token, event: { kind: "started", pid } }),
      read: readPipeReportResult,
    }),
  );
  return meterClient(daemon, { seat, token, pid, questions: 0, isMetered: true });
}

function meterClient(daemon: BootedDaemon, registration: MeterScene["registration"]): MeterScene {
  const { host } = daemon;
  const sample = async (values: JsonObject): Promise<void> => {
    unwrap(
      await host.call("fleetMeter", {
        args: { ...registration, ...values },
        read: readPipeReportResult,
      }),
    );
  };
  const task = async (args: JsonObject): Promise<JsonObject> =>
    unwrap(await host.call("fleet", { args, read: readFleetReply }));
  return { daemon, registration, sample, task };
}

async function adopt(daemon: BootedDaemon, registration: MeterScene["registration"]): Promise<MeterScene> {
  const { pid, token } = registration;
  unwrap(
    await daemon.host.call("pipeSpawn", {
      args: { seat, provider: "/bin/cat", workDir: daemon.home.dir, extraArgs: [], adopt: { pid, token } },
      read: readPipeSpawnResult,
    }),
  );
  return meterClient(daemon, registration);
}

const claim = { action: "assign", seat, goal: "ref", criteria: "test" } as const;

export { adopt, claim, launchChild, meterClient, meterScene, seat };
