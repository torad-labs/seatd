import { describe, expect, test } from "bun:test";
import type { PipeControlCommand, PipeControlOutcome } from "./pipe-control-wire.ts";
import {
  type PipeInputArguments,
  type PipeInputResult,
  parsePipeInput,
  pipeInputArgumentsOf,
  pipeInputResultOf,
  readPipeInputResult,
} from "./verb-pipe-input.ts";

const NON_STRING_CAPABILITY = 123;

describe("pipeInput argument extensions", () => {
  test("parses legacy launcher arguments with no control fields", () => {
    const parsed = parsePipeInput({ seat: "lab", token: "tok", written: "1-1" });
    expect(parsed).toEqual({
      ok: true,
      value: { seat: "lab", token: "tok", written: "1-1", unwritten: undefined },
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
      seat: "lab",
      token: "tok",
      written: undefined,
      capabilities: ["desktop-set-model", "pipe-set-model", "answer-question", "answer-permission"],
      controlResult,
      begunMessage: "5eed0000-0000-4000-8000-000000000001",
      isControlReport: true,
    };
    expect(parsePipeInput(pipeInputArgumentsOf(args))).toEqual({
      ok: true,
      value: { ...args, unwritten: undefined },
    });
  });

  test("round-trips why a line was handed back unwritten, and refuses a reason that is not words", () => {
    const args: PipeInputArguments = {
      seat: "lab",
      token: "tok",
      written: undefined,
      unwritten: "1-2",
      unwrittenReason: "a clear typed in the session runs first",
    };
    expect(parsePipeInput(pipeInputArgumentsOf(args))).toEqual({ ok: true, value: args });
    expect(parsePipeInput({ seat: "lab", token: "tok", unwritten: "1-2", unwrittenReason: 1 }).ok).toBe(
      false,
    );
  });

  test("launchers retain known capabilities, ignore future ones and reject non-strings", () => {
    const launcher = { seat: "lab", token: "tok" };
    const expected = { ...launcher, written: undefined, unwritten: undefined };
    for (const capability of ["desktop-set-model", "child-seats-changed"] as const) {
      const capabilities = [capability, "future-cap"];
      expect(parsePipeInput({ ...launcher, capabilities }), capability).toEqual({
        ok: true,
        value: { ...expected, capabilities: [capability] },
      });
    }
    expect(parsePipeInput({ ...launcher, capabilities: [NON_STRING_CAPABILITY] }).ok).toBe(false);
  });
});

test("round-trips a replacement generation and refuses one that is not a non-negative integer", () => {
  const args: PipeInputArguments = { seat: "lab", token: "tok", written: undefined, replacement: 0 };
  expect(parsePipeInput(pipeInputArgumentsOf(args))).toEqual({ ok: true, value: args });
  const later: PipeInputArguments = { ...args, replacement: 3 };
  expect(parsePipeInput(pipeInputArgumentsOf(later))).toEqual({ ok: true, value: later });
  expect(parsePipeInput({ seat: "lab", token: "tok", replacement: -1 }).ok).toBe(false);
  expect(parsePipeInput({ seat: "lab", token: "tok", replacement: "1" }).ok).toBe(false);
});

describe("pipeInput control results", () => {
  test("control and child changes survive replies with or without input; absence is not a false flag", () => {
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
      { id: "c4", kind: "stopTask", task: "b1d5ag194" },
      {
        id: "c5",
        kind: "answerPermission",
        requestId: "req-1",
        toolUseId: "toolu_1",
        fingerprint: "9f2c",
        decision: "deny",
        message: "not now",
      },
    ];
    const replies: readonly PipeInputResult[] = [
      ...commands.map((control) => ({ next: undefined, control })),
      { next: undefined, childSeatsChanged: true },
      { next: { id: "1-2", line: "{}" }, childSeatsChanged: true },
      { next: undefined },
    ];
    for (const reply of replies) {
      expect(readPipeInputResult(pipeInputResultOf(reply))).toEqual({ ok: true, value: reply });
    }
    // A launcher is never handed an answer that leaves out what it answers, or names no decision.
    const whole = { id: "c6", kind: "answerPermission", requestId: "r", toolUseId: "t", fingerprint: "f" };
    expect(readPipeInputResult({ control: { ...whole, decision: "allow" } }).ok).toBe(true);
    for (const missing of ["requestId", "toolUseId", "fingerprint", "decision"]) {
      const partial = { ...whole, decision: "allow", [missing]: "" };
      expect(readPipeInputResult({ control: partial }).ok, missing).toBe(false);
    }
    expect(pipeInputResultOf({ next: undefined })).toEqual({});
    expect(readPipeInputResult({ childSeatsChanged: false }).ok).toBe(false);
  });
});
