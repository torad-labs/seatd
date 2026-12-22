import { describe, expect, test } from "bun:test";
import { parseProcessStart } from "../process-start.ts";
import {
  identityIn,
  isExitedIn,
  isTranslatedIn,
  KINFO_PROC_BYTES,
  kinfoRefusal,
  type OwnIdentity,
} from "./kinfo-proc.ts";

/*
 * The identity a `kinfo_proc` says and its layout canary, over bytes this test writes at the offsets the SDK's header
 * gives: a real Mac shows only a layout that holds, so the refusal of one that moved is stated here.
 */

const PID = 4242;
const PARENT = 4000;
const START_SECONDS = 1_763_740_800n;
const START_MICROS = 7;
const NO_DEVICE = 0xff_ff_ff_ff;
const TERMINAL = 0x10_00_00_03;
const ZOMBIE = 5;
const RUNNING_STATUS = 2;
/** `P_TRANSLATED` in sys/proc.h, and a flag beside it that says nothing of translation (`P_LP64`). */
const TRANSLATED = 0x2_00_00;
const WIDE = 0x4;
/** A structure shorter than the offsets assume. */
const SHORTER = 640;

/** Where `kinfo_proc`'s fields are, from sys/sysctl.h as offsetof gave them on an Apple Silicon Mac. */
const AT = {
  startSeconds: 0,
  startMicros: 8,
  flags: 32,
  status: 36,
  pid: 40,
  parent: 560,
  device: 572,
} as const;

/** A `kinfo_proc` holding these fields at the header's offsets, every other byte zero. */
function written(
  fields: { readonly status?: number; readonly device?: number; readonly flags?: number } = {},
): Uint8Array {
  const bytes = new Uint8Array(KINFO_PROC_BYTES);
  const view = new DataView(bytes.buffer);
  view.setBigInt64(AT.startSeconds, START_SECONDS, true);
  view.setInt32(AT.startMicros, START_MICROS, true);
  view.setUint32(AT.flags, fields.flags ?? 0, true);
  view.setUint8(AT.status, fields.status ?? RUNNING_STATUS);
  view.setInt32(AT.pid, PID, true);
  view.setInt32(AT.parent, PARENT, true);
  view.setUint32(AT.device, fields.device ?? NO_DEVICE, true);
  return bytes;
}

function startOf(text: string): NonNullable<ReturnType<typeof parseProcessStart>> {
  const start = parseProcessStart(text);
  if (start === undefined) {
    throw new Error(`${text} is no start`);
  }
  return start;
}

/** The start the written bytes say: the seconds, then the microseconds in six digits. */
const WRITTEN_START = startOf("1763740800000007");
const OWN: OwnIdentity = { pid: PID, parent: PARENT, start: WRITTEN_START };

describe("a kinfo_proc's identity", () => {
  test("names its pid, its parent, its start in microseconds since 1970, and no terminal for NODEV", () => {
    expect(identityIn(PID, { bytes: written(), length: KINFO_PROC_BYTES })).toEqual({
      kind: "known",
      value: { pid: PID, start: WRITTEN_START, parent: PARENT, terminal: 0 },
    });
    expect(identityIn(PID, { bytes: written({ device: TERMINAL }), length: KINFO_PROC_BYTES })).toMatchObject(
      {
        value: { terminal: TERMINAL },
      },
    );
  });

  test("an empty answer, the kernel's for a pid no process has, and a zombie are absent", () => {
    expect(identityIn(PID, { bytes: written(), length: 0 }).kind).toBe("absent");
    expect(identityIn(PID, { bytes: written({ status: ZOMBIE }), length: KINFO_PROC_BYTES }).kind).toBe(
      "absent",
    );
  });

  test("a structure of another size, or one naming another pid, is unreadable", () => {
    expect(identityIn(PID, { bytes: written(), length: SHORTER }).kind).toBe("unreadable");
    expect(identityIn(PID + 1, { bytes: written(), length: KINFO_PROC_BYTES }).kind).toBe("unreadable");
  });
});

describe("a kinfo_proc's exited row", () => {
  test("a zombie shows its row exited", () => {
    expect(isExitedIn(PID, { bytes: written({ status: ZOMBIE }), length: KINFO_PROC_BYTES })).toBe(true);
  });

  test("a live process, a pid no process has, a structure of another size or one naming another pid show none", () => {
    expect(isExitedIn(PID, { bytes: written(), length: KINFO_PROC_BYTES })).toBe(false);
    expect(isExitedIn(PID, { bytes: written({ status: ZOMBIE }), length: 0 })).toBe(false);
    expect(isExitedIn(PID, { bytes: written({ status: ZOMBIE }), length: SHORTER })).toBe(false);
    expect(isExitedIn(PID + 1, { bytes: written({ status: ZOMBIE }), length: KINFO_PROC_BYTES })).toBe(false);
  });
});

describe("a kinfo_proc's translation mark", () => {
  test("is read from its flags, and a structure of another size or pid shows none", () => {
    const bytes = written({ flags: TRANSLATED + WIDE });
    expect(isTranslatedIn(PID, { bytes, length: KINFO_PROC_BYTES })).toBe(true);
    expect(isTranslatedIn(PID, { bytes: written({ flags: WIDE }), length: KINFO_PROC_BYTES })).toBe(false);
    expect(isTranslatedIn(PID, { bytes, length: SHORTER })).toBe(false);
    expect(isTranslatedIn(PID + 1, { bytes, length: KINFO_PROC_BYTES })).toBe(false);
  });
});

describe("the kinfo_proc layout canary", () => {
  test("a layout whose pid, parent and start are the reading process's own holds", () => {
    expect(kinfoRefusal({ bytes: written(), length: KINFO_PROC_BYTES }, OWN)).toBeUndefined();
  });

  test("a structure of another size, or a field that moved, is refused with the field's name", () => {
    const read = { bytes: written(), length: KINFO_PROC_BYTES };
    expect(kinfoRefusal({ ...read, length: SHORTER }, OWN)).toContain("kinfo_proc is");
    expect(kinfoRefusal(read, { ...OWN, pid: PID + 1 })).toContain("p_pid");
    expect(kinfoRefusal(read, { ...OWN, parent: 1 })).toContain("e_ppid");
    expect(kinfoRefusal(read, { ...OWN, start: startOf("1763740800000008") })).toContain("p_starttime");
  });
});
