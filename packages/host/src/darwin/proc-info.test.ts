import { describe, expect, test } from "bun:test";
import { factOf, layoutRefusal, type OwnProcess, TASKALLINFO_BYTES, taskAllInfoOf } from "./proc-info.ts";

/*
 * The layout canary and the fact a `proc_taskallinfo` says, over bytes this test writes at the offsets the SDK's
 * header gives: a real Mac shows only a layout that holds, so the refusal of one that moved is stated here.
 */

const PID = 4242;
const PARENT = 4000;
const START_SECONDS = 1_763_740_800;
const START_MICROS = 7;
const INVALID_TIMEVAL_MICROS = 1_000_000;
/** 120 ms of CPU in Apple silicon's Mach units (125/3 ns each): 2,880,000 of them. */
const CPU_UNITS = 2_880_000n;
const APPLE_SILICON = { numer: 125, denom: 3 };
const NO_DEVICE = 0xff_ff_ff_ff;
const TERMINAL = 0x10_00_00_03;
const STOPPED = 4;
const ZOMBIE = 5;
const RUNNING_STATUS = 2;
/** `PROC_FLAG_SLEADER` and `PROC_FLAG_CONTROLT` (sys/proc_info.h). */
const SESSION_LEADER = 0x20;
const ON_CONTROLLING_TERMINAL = 0x80;
/** A structure one field shorter than the offsets assume. */
const SHORTER = 224;

/** Where `proc_taskallinfo`'s fields are, from sys/proc_info.h as offsetof gave them on an Apple Silicon Mac. */
const AT = {
  flags: 0,
  status: 4,
  pid: 12,
  parent: 16,
  comm: 48,
  name: 64,
  group: 100,
  device: 108,
  foregroundGroup: 112,
  startSeconds: 120,
  startMicros: 128,
  userTime: 152,
  threads: 220,
  runningThreads: 224,
} as const;

/** A `proc_taskallinfo` holding these fields at the header's offsets, every other byte zero. */
function written(fields: {
  readonly flags?: number;
  readonly status?: number;
  readonly device?: number;
  readonly name?: string;
  readonly runningThreads?: number;
  readonly startMicros?: number;
}): Uint8Array {
  const bytes = new Uint8Array(TASKALLINFO_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(AT.flags, fields.flags ?? 0, true);
  view.setUint32(AT.status, fields.status ?? RUNNING_STATUS, true);
  view.setInt32(AT.pid, PID, true);
  view.setInt32(AT.parent, PARENT, true);
  bytes.set(new TextEncoder().encode("sleep"), AT.comm);
  bytes.set(new TextEncoder().encode(fields.name ?? ""), AT.name);
  view.setInt32(AT.group, PID, true);
  view.setUint32(AT.device, fields.device ?? NO_DEVICE, true);
  view.setInt32(AT.foregroundGroup, PID, true);
  view.setBigUint64(AT.startSeconds, BigInt(START_SECONDS), true);
  view.setBigUint64(AT.startMicros, BigInt(fields.startMicros ?? START_MICROS), true);
  view.setBigUint64(AT.userTime, CPU_UNITS, true);
  view.setInt32(AT.threads, 1, true);
  view.setInt32(AT.runningThreads, fields.runningThreads ?? 0, true);
  return bytes;
}

const OWN: OwnProcess = { pid: PID, parent: PARENT };

describe("the layout canary", () => {
  test("a layout with the reading process's pid and parent and a valid kernel start holds", () => {
    expect(layoutRefusal({ bytes: written({}), length: TASKALLINFO_BYTES }, OWN)).toBeUndefined();
  });

  test("a structure of another size, or a field that moved, is refused with the field's name", () => {
    expect(layoutRefusal({ bytes: written({}), length: SHORTER }, OWN)).toContain("proc_taskallinfo");
    expect(
      layoutRefusal({ bytes: written({}), length: TASKALLINFO_BYTES }, { ...OWN, pid: PID + 1 }),
    ).toContain("pbi_pid");
    expect(layoutRefusal({ bytes: written({}), length: TASKALLINFO_BYTES }, { ...OWN, parent: 1 })).toContain(
      "pbi_ppid",
    );
    expect(
      layoutRefusal(
        { bytes: written({ startMicros: INVALID_TIMEVAL_MICROS }), length: TASKALLINFO_BYTES },
        OWN,
      ),
    ).toContain("pbi_start_tvsec");
  });
});

describe("a fact from proc_taskallinfo", () => {
  test("the start is microseconds since 1970, CPU is in 10 ms, and no terminal reads 0", () => {
    expect<unknown>(factOf(taskAllInfoOf(written({})), APPLE_SILICON)).toEqual({
      kind: "known",
      value: {
        pid: PID,
        start: `${START_SECONDS}000007`,
        parent: PARENT,
        group: PID,
        terminal: 0,
        foregroundGroup: 0,
        isSessionLeader: false,
        run: "sleeping",
        cpuTicks: 12,
        command: "sleep",
      },
    });
  });

  test("a session's leader is told by its flag alone, among the others", () => {
    const leads = [SESSION_LEADER, ON_CONTROLLING_TERMINAL, SESSION_LEADER + ON_CONTROLLING_TERMINAL].map(
      (flags) => {
        const read = factOf(taskAllInfoOf(written({ flags, device: TERMINAL })), APPLE_SILICON);
        return read.kind === "known" && read.value.isSessionLeader;
      },
    );
    expect(leads).toEqual([true, false, true]);
  });

  test("a terminal is its device, the longer name wins over the short one, and the run state follows the threads", () => {
    const read = factOf(
      taskAllInfoOf(written({ device: TERMINAL, name: "a-name-past-sixteen-bytes", runningThreads: 1 })),
      APPLE_SILICON,
    );
    expect(read).toMatchObject({
      kind: "known",
      value: {
        terminal: TERMINAL,
        foregroundGroup: PID,
        command: "a-name-past-sixteen-bytes",
        run: "running",
      },
    });
    expect(
      factOf(taskAllInfoOf(written({ status: STOPPED, runningThreads: 1 })), APPLE_SILICON),
    ).toMatchObject({
      value: { run: "stopped" },
    });
    expect(factOf(taskAllInfoOf(written({ status: ZOMBIE })), APPLE_SILICON)).toEqual({ kind: "absent" });
  });
});
