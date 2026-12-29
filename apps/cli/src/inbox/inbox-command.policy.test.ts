import { expect, test } from "bun:test";
import { parseInboxCommand } from "./inbox-command.policy.ts";

/*
 * `seatd inbox` reads a dash word where <seat> goes as an option it does not know, never as a seat's name, and
 * takes every word after `--` as an operand, so a seat whose name starts with a dash is still reachable.
 */

test("send treats a dash word as an option before the seat, a name after -- and text after the seat", () => {
  expect(parseInboxCommand(["inbox", "send", "-w", "builder", "hi"])).toMatchObject({
    ok: false,
    error: { reason: expect.stringContaining("a seat that starts with a dash goes after --") },
  });
  expect(parseInboxCommand(["inbox", "send", "--now", "--", "-w", "hi", "there"])).toMatchObject({
    ok: true,
    value: { action: "send", seat: "-w", isNow: true, textWords: ["hi", "there"] },
  });
  expect(parseInboxCommand(["inbox", "send", "builder", "-1", "is", "the", "answer"])).toMatchObject({
    ok: true,
    value: { seat: "builder", textWords: ["-1", "is", "the", "answer"] },
  });
  expect(parseInboxCommand(["inbox", "send", "builder", "-"])).toMatchObject({
    ok: true,
    value: { seat: "builder", textWords: ["-"] },
  });
});

test("the separator allows dash-prefixed operands, not extra operands or options before it", () => {
  expect(parseInboxCommand(["inbox", "pending", "-v", "builder"])).toMatchObject({
    ok: false,
    error: { reason: "unexpected option -v" },
  });
  expect(parseInboxCommand(["inbox", "cancel", "-x", "builder"])).toMatchObject({
    ok: false,
    error: { reason: "unexpected option -x" },
  });
  expect(parseInboxCommand(["inbox", "cancel", "--", "-w", "m1"])).toMatchObject({
    ok: true,
    value: { action: "cancel", seat: "-w", messageId: "m1" },
  });
  expect(parseInboxCommand(["inbox", "stop", "builder", "--", "extra"])).toMatchObject({
    ok: false,
    error: { reason: "inbox stop needs 1 operand(s); see seatd inbox --help" },
  });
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

test("global options are read up to the message text; in it -h is a word, a -- option is refused and a final --json counts", () => {
  expect(parseInboxCommand(["inbox", "send", "-h"])).toMatchObject({ ok: true, value: { isHelp: true } });
  expect(
    parseInboxCommand([
      "inbox",
      "send",
      "--from",
      "lead",
      "builder",
      "--root",
      "/r",
      "what",
      "does",
      "-h",
      "do",
    ]),
  ).toMatchObject({
    ok: true,
    value: { seat: "builder", fromLabel: "lead", root: "/r", textWords: ["what", "does", "-h", "do"] },
  });
  for (const option of ["--help", "--root", "--json"]) {
    expect(parseInboxCommand(["inbox", "send", "builder", "run", option, "x"]), option).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining(`${option} follows the message text`), isJson: false },
    });
  }
  expect(parseInboxCommand(["inbox", "send", "builder", "hi", "--json"])).toMatchObject({
    ok: true,
    value: { textWords: ["hi"], isJson: true },
  });
  expect(parseInboxCommand(["inbox", "send", "builder", "--", "hi", "--json"])).toMatchObject({
    ok: true,
    value: { textWords: ["hi", "--json"], isJson: false },
  });
});
