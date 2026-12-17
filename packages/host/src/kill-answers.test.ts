import { describe, expect, test } from "bun:test";
import {
  deliveryOf,
  groupPresenceOf,
  holdingOf,
  isProcessNumber,
  type KillAnswer,
  killAnswerOf,
  presenceAfter,
} from "./kill-answers.ts";
import type { ProcessIdentity, Read } from "./process-facts.port.ts";
import type { ExactProcess, Presence } from "./process-signals.port.ts";
import { parseProcessStart } from "./process-start.ts";

/*
 * The one reading of kill(2)'s answers: what each says of whether a process is there, and so whether anything may be
 * ended, removed or signalled on it. Only ESRCH says a process is gone; every answer that says nothing is `unknown`.
 */

function start(text: string): ExactProcess["start"] {
  const parsed = parseProcessStart(text);
  if (parsed === undefined) {
    throw new Error(`${text} is not a start`);
  }
  return parsed;
}

const PID = 4100;
const INIT_PID = 1;
/** The largest pid `pid_t` holds. */
const LARGEST_PID = 2_147_483_647;
/** Added to a pid, a number that is not a whole one. */
const HALF = 0.5;
const LIFE: ExactProcess = { pid: PID, start: start("700") };
const ANSWERS: readonly KillAnswer[] = [
  "taken",
  "ESRCH",
  "EPERM",
  "EINVAL",
  "EACCES",
  "ENOENT",
  "ENOMEM",
  "unlisted",
];
const SAY_NOTHING: readonly KillAnswer[] = ["EINVAL", "EACCES", "ENOENT", "ENOMEM", "unlisted"];

function identityRead(read: Read<string>): (pid: number) => Read<ProcessIdentity> {
  return (pid: number): Read<ProcessIdentity> => {
    if (read.kind !== "known") {
      return read;
    }
    return { kind: "known", value: { pid, start: start(read.value), parent: 1, terminal: 0 } };
  };
}

/** What the table shows of a pid's exited, unreaped row: the start it writes there. */
function exitedRead(read: Read<string>): (pid: number) => Read<ExactProcess["start"]> {
  return (): Read<ExactProcess["start"]> => {
    if (read.kind !== "known") {
      return read;
    }
    return { kind: "known", value: start(read.value) };
  };
}

const NO_ROW: Read<string> = { kind: "absent" };
const REFUSED_ROW: Read<string> = { kind: "unreadable", reason: "refused" };
/** The exited row of the life asked about, and of a later life of the same pid. */
const OWN_ZOMBIE: Read<string> = { kind: "known", value: "700" };
const LATER_ZOMBIE: Read<string> = { kind: "known", value: "701" };

function presence(
  answer: KillAnswer,
  target: ExactProcess | { readonly pid: number },
  read: Read<string>,
): Presence {
  return presenceAfter(answer, { target, identity: identityRead(read), exited: exitedRead(NO_ROW) });
}

/** Whether `target` is there where the table shows no live row of its pid, and `exited` of an exited one. */
function presenceUnlisted(
  answer: KillAnswer,
  shown: { readonly target: ExactProcess | { readonly pid: number }; readonly exited: Read<string> },
): Presence {
  return presenceAfter(answer, {
    target: shown.target,
    identity: identityRead(NO_ROW),
    exited: exitedRead(shown.exited),
  });
}

describe("what each answer kill(2) gives says of the number", () => {
  test("taken and EPERM say there is one, ESRCH that there is none, and every other answer says nothing", () => {
    expect(ANSWERS.map((answer) => [answer, holdingOf(answer)])).toEqual([
      ["taken", "has"],
      ["ESRCH", "hasNone"],
      ["EPERM", "has"],
      ["EINVAL", "unsaid"],
      ["EACCES", "unsaid"],
      ["ENOENT", "unsaid"],
      ["ENOMEM", "unsaid"],
      ["unlisted", "unsaid"],
    ]);
  });

  test("a code the table does not name is unlisted, and says nothing", () => {
    for (const code of ["EIO", "EAGAIN", "ERR_SOMETHING", "", "taken", "unlisted"]) {
      expect(killAnswerOf(code)).toBe("unlisted");
    }
    expect(killAnswerOf("ESRCH")).toBe("ESRCH");
  });

  test("only a positive number pid_t holds names one process", () => {
    const numbers = [INIT_PID, PID, LARGEST_PID];
    expect(numbers.map(isProcessNumber)).toEqual([true, true, true]);
    const others = [0, -1, -PID, PID + HALF, Number.NaN, LARGEST_PID + 1];
    expect(others.map(isProcessNumber)).toEqual([false, false, false, false, false, false]);
  });
});

describe("whether one life of a pid is still there", () => {
  test("its start read again is alive, and another start is gone", () => {
    for (const answer of ["taken", "EPERM"] as const) {
      expect(presence(answer, LIFE, { kind: "known", value: "700" })).toBe("alive");
      expect(presence(answer, LIFE, { kind: "known", value: "701" })).toBe("gone");
    }
  });

  test("a process the system has and the table shows no row of, live or exited, is unknown, never gone", () => {
    for (const answer of ["taken", "EPERM"] as const) {
      expect(presenceUnlisted(answer, { target: LIFE, exited: NO_ROW })).toBe("unknown");
      expect(presenceUnlisted(answer, { target: LIFE, exited: REFUSED_ROW })).toBe("unknown");
    }
  });

  test("a zombie, every thread of it ended, of that life or of a later one, is gone", () => {
    for (const answer of ["taken", "EPERM"] as const) {
      expect(presenceUnlisted(answer, { target: LIFE, exited: OWN_ZOMBIE })).toBe("gone");
      expect(presenceUnlisted(answer, { target: LIFE, exited: LATER_ZOMBIE })).toBe("gone");
    }
  });

  test("a zombie asked about by its pid alone is unknown, never gone", () => {
    expect(presenceUnlisted("taken", { target: { pid: PID }, exited: OWN_ZOMBIE })).toBe("unknown");
  });

  test("a start that cannot be read is unknown, never gone", () => {
    expect(presence("taken", LIFE, { kind: "unreadable", reason: "refused" })).toBe("unknown");
  });

  test("ESRCH is gone whatever is known of it, and an answer that says nothing is unknown", () => {
    expect(presence("ESRCH", LIFE, { kind: "known", value: "700" })).toBe("gone");
    expect(presence("ESRCH", { pid: PID }, { kind: "absent" })).toBe("gone");
    for (const answer of SAY_NOTHING) {
      expect(presence(answer, LIFE, { kind: "known", value: "700" })).toBe("unknown");
    }
  });

  test("a process known by its pid alone is never alive, whatever has the number now", () => {
    for (const answer of ["taken", "EPERM"] as const) {
      expect(presence(answer, { pid: PID }, { kind: "known", value: "700" })).toBe("unknown");
    }
  });
});

describe("what became of a signal", () => {
  test("taken is sent, ESRCH is gone, and every refusal sent nothing", () => {
    expect(ANSWERS.map((answer) => [answer, deliveryOf(answer)])).toEqual([
      ["taken", "sent"],
      ["ESRCH", "gone"],
      ["EPERM", "refused"],
      ["EINVAL", "refused"],
      ["EACCES", "refused"],
      ["ENOENT", "refused"],
      ["ENOMEM", "refused"],
      ["unlisted", "refused"],
    ]);
  });

  test("a group the system has, has not, or does not say", () => {
    expect(ANSWERS.map((answer) => groupPresenceOf(answer))).toEqual([
      "known",
      "gone",
      "known",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
  });
});
