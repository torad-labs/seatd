import { describe, expect, test } from "bun:test";
import { helloCapabilities } from "./capabilities.ts";
import type { PipeControlCommand, PipeControlOutcome } from "./pipe-control-wire.ts";
import { SILENT_FOR_CAPABILITY } from "./seat-silence.ts";
import {
  CHILD_SEATS_CHANGED_CAPABILITY,
  type PipeInputArguments,
  type PipeInputResult,
  parsePipeInput,
  pipeInputArgumentsOf,
  pipeInputResultOf,
  readPipeInputResult,
} from "./verb-pipe-input.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";

const NON_STRING_CAPABILITY = 123;

describe("pipeInput argument extensions", () => {
  test("parses legacy launcher arguments with no control fields", () => {
    const parsed = parsePipeInput({ seat: "eli", token: "tok", written: "1-1" });
    expect(parsed).toEqual({
      ok: true,
      value: { seat: "eli", token: "tok", written: "1-1", unwritten: undefined },
    });
  });

  test("round-trips capabilities, controlResult, and isControlReport", () => {
    const controlResult: PipeControlOutcome = {
      id: "ctrl-1",
      ok: true,
      via: "desktop",
      note: "switched",
    };
    const args: PipeInputArguments = {
      seat: "eli",
      token: "tok",
      written: undefined,
      capabilities: ["desktop-set-model", "pipe-set-model", "answer-question"],
      controlResult,
      isControlReport: true,
    };
    expect(parsePipeInput(pipeInputArgumentsOf(args))).toEqual({
      ok: true,
      value: { ...args, unwritten: undefined },
    });
  });

  test("round-trips why a line was handed back unwritten, and refuses a reason that is not words", () => {
    const args: PipeInputArguments = {
      seat: "eli",
      token: "tok",
      written: undefined,
      unwritten: "1-2",
      unwrittenReason: "a clear typed in the session runs first",
    };
    expect(parsePipeInput(pipeInputArgumentsOf(args))).toEqual({ ok: true, value: args });
    expect(parsePipeInput({ seat: "eli", token: "tok", unwritten: "1-2", unwrittenReason: 1 }).ok).toBe(
      false,
    );
  });

  test("ignores unknown future capabilities while refusing non-string elements", () => {
    expect(
      parsePipeInput({ seat: "eli", token: "tok", capabilities: ["desktop-set-model", "future-cap"] }),
    ).toEqual({
      ok: true,
      value: {
        seat: "eli",
        token: "tok",
        written: undefined,
        unwritten: undefined,
        capabilities: ["desktop-set-model"],
      },
    });
    expect(parsePipeInput({ seat: "eli", token: "tok", capabilities: [NON_STRING_CAPABILITY] }).ok).toBe(
      false,
    );
  });
});

test("round-trips a replacement generation and refuses one that is not a non-negative integer", () => {
  const args: PipeInputArguments = { seat: "eli", token: "tok", written: undefined, replacement: 0 };
  expect(parsePipeInput(pipeInputArgumentsOf(args))).toEqual({ ok: true, value: args });
  const later: PipeInputArguments = { ...args, replacement: 3 };
  expect(parsePipeInput(pipeInputArgumentsOf(later))).toEqual({ ok: true, value: later });
  expect(parsePipeInput({ seat: "eli", token: "tok", replacement: -1 }).ok).toBe(false);
  expect(parsePipeInput({ seat: "eli", token: "tok", replacement: "1" }).ok).toBe(false);
});

describe("pipeInput control results", () => {
  test("round-trips control commands in pipeInput results alongside empty replies", () => {
    const commands: readonly PipeControlCommand[] = [
      { id: "c1", kind: "desktopSetModel", hostSession: "local_abc", model: "claude-opus-4-6" },
      { id: "c2", kind: "pipeSetModel", model: "claude-antigravity--gem-4-carbon" },
      {
        id: "c3",
        kind: "answerQuestion",
        toolUseId: "toolu_9",
        answers: { question: "Yes" },
        annotations: { question: { notes: "clear" } },
      },
    ];
    for (const control of commands) {
      const reply: PipeInputResult = { next: undefined, control };
      expect(readPipeInputResult(pipeInputResultOf(reply))).toEqual({ ok: true, value: reply });
    }
    expect(readPipeInputResult(pipeInputResultOf({ next: undefined }))).toEqual({
      ok: true,
      value: { next: undefined },
    });
  });
});

describe("pipeInput child seats changed", () => {
  test("the daemon's hello offers it in its place, after silent-for, so a launcher knows its ask is answered when its seats change", () => {
    const hello = helloCapabilities(VERB_CAPABILITIES);
    expect(hello.indexOf(CHILD_SEATS_CHANGED_CAPABILITY)).toBe(hello.indexOf(SILENT_FOR_CAPABILITY) + 1);
  });

  test("a launcher that shows its program's seats says so among its capabilities", () => {
    const parsed = parsePipeInput({ seat: "eli", token: "tok", capabilities: ["child-seats-changed"] });
    expect(parsed.ok && parsed.value.capabilities).toEqual(["child-seats-changed"]);
  });

  test("round-trips with and without a line, and is absent when nothing changed", () => {
    const replies: readonly PipeInputResult[] = [
      { next: undefined, childSeatsChanged: true },
      { next: { id: "1-2", line: "{}" }, childSeatsChanged: true },
      { next: undefined },
    ];
    for (const reply of replies) {
      expect(readPipeInputResult(pipeInputResultOf(reply))).toEqual({ ok: true, value: reply });
    }
    expect(pipeInputResultOf({ next: undefined })).toEqual({});
  });

  test("a value other than true is malformed", () => {
    expect(readPipeInputResult({ childSeatsChanged: false }).ok).toBe(false);
  });
});
