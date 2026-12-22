import { expect, test } from "bun:test";
import { parseInboxCommand } from "./inbox-command.policy.ts";

/*
 * `seatd inbox` reads a dash word where <seat> goes as an option it does not know, never as a seat's name, and
 * takes every word after `--` as an operand, so a seat whose name starts with a dash is still reachable.
 */

test("an unknown single-dash option before the seat is a usage failure, not a seat named -w", () => {
  expect(parseInboxCommand(["inbox", "send", "-w", "builder", "hi"])).toMatchObject({ ok: false });
  expect(parseInboxCommand(["inbox", "pending", "-v", "builder"])).toMatchObject({ ok: false });
  expect(parseInboxCommand(["inbox", "cancel", "-x", "builder"])).toMatchObject({ ok: false });
});

test("after -- a dash word is the seat, for send and for an action", () => {
  expect(parseInboxCommand(["inbox", "send", "--now", "--", "-w", "hi", "there"])).toMatchObject({
    ok: true,
    value: { action: "send", seat: "-w", isNow: true, textWords: ["hi", "there"] },
  });
  expect(parseInboxCommand(["inbox", "cancel", "--", "-w", "m1"])).toMatchObject({
    ok: true,
    value: { action: "cancel", seat: "-w", messageId: "m1" },
  });
});

test("a dash word after the seat is still text, and a lone dash still reads the text from stdin", () => {
  expect(parseInboxCommand(["inbox", "send", "builder", "-1", "is", "the", "answer"])).toMatchObject({
    ok: true,
    value: { seat: "builder", textWords: ["-1", "is", "the", "answer"] },
  });
  expect(parseInboxCommand(["inbox", "send", "builder", "-"])).toMatchObject({
    ok: true,
    value: { seat: "builder", textWords: ["-"] },
  });
});

test("an action still takes exactly its operands, whether they come before or after --", () => {
  expect(parseInboxCommand(["inbox", "stop", "builder", "--", "extra"])).toMatchObject({ ok: false });
  expect(parseInboxCommand(["inbox", "now", "builder", "--", "m1"])).toMatchObject({
    ok: true,
    value: { action: "now", seat: "builder", messageId: "m1" },
  });
});

test("a message is a person's unless --program says a program wrote it", () => {
  expect(parseInboxCommand(["inbox", "send", "--from", "ci", "--program", "builder", "built"])).toMatchObject(
    {
      ok: true,
      value: { seat: "builder", fromLabel: "ci", isProgram: true, textWords: ["built"] },
    },
  );
  expect(parseInboxCommand(["inbox", "send", "builder", "built"])).toMatchObject({
    ok: true,
    value: { isProgram: false },
  });
});

test("--id and --from each need a value: left without one, or given an empty one, they are refused naming the option", () => {
  for (const option of ["--id", "--from"]) {
    for (const words of [
      ["inbox", "send", "builder", option],
      ["inbox", "send", `${option}=`, "builder", "hi"],
    ]) {
      expect(parseInboxCommand(words)).toMatchObject({
        ok: false,
        error: { reason: `${option} needs a value` },
      });
    }
  }
});
