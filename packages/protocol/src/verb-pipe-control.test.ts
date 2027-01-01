import { describe, expect, test } from "bun:test";
import {
  type PipeControlAnswerQuestionResult,
  type PipeControlArguments,
  type PipeControlResult,
  parsePipeControl,
  pipeControlArgumentsOf,
} from "./verb-pipe-control.ts";
import { pipeControlResultOf, readPipeControlResult } from "./verb-pipe-control-results.ts";

const NAMED = { requestId: "req-1", toolUseId: "toolu_1", fingerprint: "9f2c" } as const;

describe("pipeControl arguments", () => {
  test("trim plain spaces but never accept empty models or trim away forbidden controls", () => {
    const parsed = parsePipeControl({
      seat: "lab",
      action: { kind: "setModel", model: "  claude-opus-4-6  " },
    });
    if (!parsed.ok) {
      throw new Error(parsed.error.reason);
    }
    const expected = { seat: "lab", action: { kind: "setModel", model: "claude-opus-4-6" } } as const;
    expect(parsed.value).toEqual(expected);
    expect(pipeControlArgumentsOf(parsed.value)).toEqual(expected);

    for (const model of ["", "   ", "claude\nopus", "claude\r", "claude\t1", "bad\u0000model"]) {
      expect(parsePipeControl({ seat: "lab", action: { kind: "setModel", model } }).ok, model).toBe(false);
    }
  });

  test("round-trips answerQuestion allow with annotations and deny with message", () => {
    const allow: PipeControlArguments = {
      seat: "lab",
      action: {
        kind: "answerQuestion",
        toolUseId: "toolu_123",
        answers: { "Pick one": "Option A" },
        annotations: { "Pick one": { notes: "fastest" } },
      },
    };
    expect(parsePipeControl(pipeControlArgumentsOf(allow))).toEqual({ ok: true, value: allow });

    const deny: PipeControlArguments = {
      seat: "lab",
      action: { kind: "answerQuestion", deny: true, message: "not now" },
    };
    expect(parsePipeControl(pipeControlArgumentsOf(deny))).toEqual({ ok: true, value: deny });
  });

  test("an answer cannot drop contradictory or mistyped fields to look like an allow or denial", () => {
    const question = { kind: "answerQuestion" };
    const allow = { ...question, answers: { question: "A" } };
    const deny = { ...question, deny: true };
    const refused = [
      question,
      { ...question, answers: {} },
      { ...allow, deny: true },
      { ...deny, annotations: { question: { notes: "n" } } },
      { ...allow, message: "why" },
      { ...allow, annotations: null },
      { ...deny, answers: null },
    ];
    for (const action of refused) {
      expect(parsePipeControl({ seat: "lab", action }), JSON.stringify(action)).toMatchObject({
        ok: false,
        error: { code: "MALFORMED", reason: expect.stringContaining("answerQuestion") },
      });
    }
    expect(parsePipeControl({ seat: "lab", action: { kind: "unknown" } })).toMatchObject({
      ok: false,
      error: {
        reason: "pipeControl action.kind must be setModel, setEffort, answerQuestion or answerPermission",
      },
    });
  });
});

describe("pipeControl answerPermission arguments", () => {
  const whole = { kind: "answerPermission", ...NAMED, decision: "allow" } as const;

  test("an allow and a denial round-trip with the request, tool call and fingerprint they name", () => {
    for (const decision of [{ decision: "allow" }, { decision: "deny", message: "not now" }] as const) {
      const action = { kind: "answerPermission", ...NAMED, ...decision } as const;
      const call: PipeControlArguments = { seat: "lab", action };
      expect(parsePipeControl(pipeControlArgumentsOf(call))).toEqual({ ok: true, value: call });
    }
  });

  test("an answer that leaves out what it answers, or names no one decision, is malformed", () => {
    const unnamed = [
      { kind: "answerPermission", toolUseId: "toolu_1", fingerprint: "9f2c", decision: "allow" },
      { ...whole, toolUseId: "" },
      { ...whole, fingerprint: "   " },
      { ...whole, fingerprint: 12 },
      { kind: "answerPermission", ...NAMED },
      { ...whole, decision: "always" },
      { ...whole, message: "why" },
      { ...whole, decision: "deny", message: 7 },
    ];
    for (const action of unnamed) {
      expect(parsePipeControl({ seat: "lab", action }), JSON.stringify(action)).toMatchObject({
        ok: false,
        error: { code: "MALFORMED", reason: expect.stringContaining("answerPermission") },
      });
    }
    // What names a request to use a tool makes no answer to a question, whatever else it carries.
    expect(parsePipeControl({ seat: "lab", action: { ...whole, kind: "answerQuestion" } }).ok).toBe(false);
  });
});

test("only an explicit opt-in allows the daemon to send an uncertain result", () => {
  const action = { kind: "setModel", model: "claude-opus-4-6" } as const;
  const legacy = { seat: "lab", action };
  const modern = { ...legacy, shouldReportUncertain: true } as const;
  expect(pipeControlArgumentsOf(legacy)).toEqual(legacy);
  const wire = pipeControlArgumentsOf(modern);
  expect(wire).toEqual({ ...legacy, acceptUncertain: true });
  expect(parsePipeControl(wire)).toEqual({ ok: true, value: modern });
  expect(parsePipeControl({ ...legacy, acceptUncertain: "true" })).toEqual({ ok: true, value: legacy });
});

describe("pipeControl results", () => {
  test("round-trips setModel switched and unsupported replies with wire persistedInDesktop", () => {
    const switched: PipeControlResult = {
      seat: "lab",
      kind: "setModel",
      model: "claude-opus-4-6",
      via: "desktop",
      isPersistedInDesktop: true,
      note: "Switched model",
    };
    const wire = pipeControlResultOf(switched);
    expect(wire.persistedInDesktop).toBe(true);
    expect(readPipeControlResult(wire)).toEqual({ ok: true, value: switched });

    const unsupported: PipeControlResult = {
      seat: "lab",
      kind: "setModel",
      status: "unsupported",
      reason: "seat lab is not a pipe seat",
    };
    expect(readPipeControlResult(pipeControlResultOf(unsupported))).toEqual({ ok: true, value: unsupported });
  });

  test("round-trips answerQuestion answered, not-pending, unsupported, and uncertain replies", () => {
    const replies: readonly PipeControlAnswerQuestionResult[] = [
      {
        seat: "lab",
        kind: "answerQuestion",
        status: "answered",
        requestId: "req-1",
        toolUseId: "toolu_1",
        behavior: "allow",
      },
      {
        seat: "lab",
        kind: "answerQuestion",
        status: "not-pending",
        reason: "no pending AskUserQuestion on seat",
      },
      {
        seat: "lab",
        kind: "answerQuestion",
        status: "unsupported",
        reason: "launcher predates pipe-control",
      },
      {
        seat: "lab",
        kind: "answerQuestion",
        status: "uncertain",
        reason: "the answer was still being written to the program when 7000 ms ran out; it may still land",
      },
    ];
    for (const reply of replies) {
      expect(readPipeControlResult(pipeControlResultOf(reply))).toEqual({ ok: true, value: reply });
      // The same words answer a request to use a tool, under its own kind.
      const permission: PipeControlAnswerQuestionResult = { ...reply, kind: "answerPermission" };
      expect(readPipeControlResult(pipeControlResultOf(permission))).toEqual({ ok: true, value: permission });
    }
  });
});

describe("pipeControl results that say what may still take effect", () => {
  test("round-trips an uncertain setModel and a switch a Desktop call may still follow", () => {
    const uncertain: PipeControlResult = {
      seat: "lab",
      kind: "setModel",
      status: "uncertain",
      reason: "writing set_model to the program failed part way; the switch may still take effect",
    };
    // Only status and reason: a reader that predates `uncertain` finds no model, via or persistedInDesktop in it,
    // so it fails to read it rather than mistaking it for a switch.
    expect(pipeControlResultOf(uncertain)).toEqual({
      seat: "lab",
      kind: "setModel",
      status: "uncertain",
      reason: uncertain.reason,
    });
    expect(readPipeControlResult(pipeControlResultOf(uncertain))).toEqual({ ok: true, value: uncertain });

    const mayLand: PipeControlResult = {
      seat: "lab",
      kind: "setModel",
      model: "claude-opus-4-6",
      via: "pipe",
      isPersistedInDesktop: false,
      canStillLand: true,
    };
    expect(pipeControlResultOf(mayLand).mayStillLand).toBe(true);
    expect(readPipeControlResult(pipeControlResultOf(mayLand))).toEqual({ ok: true, value: mayLand });
  });

  test("reads a switch from a daemon that never says mayStillLand as one nothing may still follow", () => {
    const fromOlderDaemon = {
      seat: "lab",
      kind: "setModel",
      model: "claude-opus-4-6",
      via: "pipe",
      persistedInDesktop: false,
    };
    expect(readPipeControlResult(fromOlderDaemon)).toEqual({
      ok: true,
      value: {
        seat: "lab",
        kind: "setModel",
        model: "claude-opus-4-6",
        via: "pipe",
        isPersistedInDesktop: false,
      },
    });
  });
});
