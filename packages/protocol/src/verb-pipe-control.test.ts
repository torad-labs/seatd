import { describe, expect, test } from "bun:test";
import {
  PIPE_CONTROL_CAPABILITY,
  PIPE_CONTROL_VERB,
  type PipeControlArguments,
  type PipeControlResult,
  parsePipeControl,
  pipeControlArgumentsOf,
} from "./verb-pipe-control.ts";
import { pipeControlResultOf, readPipeControlResult } from "./verb-pipe-control-results.ts";
import { VERB_TABLE } from "./verbs.ts";

describe("pipeControl verb spec", () => {
  test("is registered behind pipe-control at 44, effort at 59, and targets seat", () => {
    expect(VERB_TABLE.pipeControl).toBe(PIPE_CONTROL_VERB);
    expect(PIPE_CONTROL_VERB.targetArgument).toBe("seat");
    expect(PIPE_CONTROL_VERB.capability).toBe(PIPE_CONTROL_CAPABILITY);
    expect(PIPE_CONTROL_VERB.addedCapabilities).toEqual([
      { capability: PIPE_CONTROL_CAPABILITY, place: 44, optIn: undefined },
      { capability: "pipe-control-effort", place: 59, optIn: undefined },
    ]);
  });
});

describe("pipeControl arguments", () => {
  test("round-trips setModel with trimmed model name", () => {
    const args: PipeControlArguments = {
      seat: "local_11111111-2222-4333-8444-555555555555",
      action: { kind: "setModel", model: "claude-antigravity--gem-4-carbon" },
    };
    expect(parsePipeControl(pipeControlArgumentsOf(args))).toEqual({ ok: true, value: args });
    expect(
      parsePipeControl({ seat: "eli", action: { kind: "setModel", model: "  claude-opus-4-6  " } }),
    ).toEqual({
      ok: true,
      value: { seat: "eli", action: { kind: "setModel", model: "claude-opus-4-6" } },
    });
  });

  test("refuses empty or control-character models", () => {
    for (const model of ["", "   ", "claude\nopus", "claude\r", "claude\t1", "bad\u0000model"]) {
      const parsed = parsePipeControl({ seat: "eli", action: { kind: "setModel", model } });
      expect(parsed.ok).toBe(false);
    }
  });

  test("round-trips answerQuestion allow with annotations and deny with message", () => {
    const allow: PipeControlArguments = {
      seat: "eli",
      action: {
        kind: "answerQuestion",
        toolUseId: "toolu_123",
        answers: { "Pick one": "Option A" },
        annotations: { "Pick one": { notes: "fastest" } },
      },
    };
    expect(parsePipeControl(pipeControlArgumentsOf(allow))).toEqual({ ok: true, value: allow });

    const deny: PipeControlArguments = {
      seat: "eli",
      action: { kind: "answerQuestion", deny: true, message: "not now" },
    };
    expect(parsePipeControl(pipeControlArgumentsOf(deny))).toEqual({ ok: true, value: deny });
  });

  test("refuses answerQuestion without deny or non-empty answers, or combining both", () => {
    expect(parsePipeControl({ seat: "eli", action: { kind: "answerQuestion" } }).ok).toBe(false);
    expect(parsePipeControl({ seat: "eli", action: { kind: "answerQuestion", answers: {} } }).ok).toBe(false);
    expect(
      parsePipeControl({
        seat: "eli",
        action: { kind: "answerQuestion", deny: true, answers: { question: "A" } },
      }).ok,
    ).toBe(false);
    expect(parsePipeControl({ seat: "eli", action: { kind: "unknown" } }).ok).toBe(false);
  });

  test("refuses fields the answer would silently drop: a denial's annotations, an allow's message, null", () => {
    const refusedActions = [
      { kind: "answerQuestion", deny: true, annotations: { question: { notes: "n" } } },
      { kind: "answerQuestion", answers: { question: "A" }, message: "why" },
      { kind: "answerQuestion", answers: { question: "A" }, annotations: null },
      { kind: "answerQuestion", deny: true, answers: null },
    ];
    for (const action of refusedActions) {
      expect(parsePipeControl({ seat: "eli", action }).ok).toBe(false);
    }
  });
});

test("only an explicit opt-in allows the daemon to send an uncertain result", () => {
  const action = { kind: "setModel", model: "claude-opus-4-6" } as const;
  const legacy = { seat: "eli", action };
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
      seat: "eli",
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
      seat: "eli",
      kind: "setModel",
      status: "unsupported",
      reason: "seat eli is not a pipe seat",
    };
    expect(readPipeControlResult(pipeControlResultOf(unsupported))).toEqual({ ok: true, value: unsupported });
  });

  test("round-trips answerQuestion answered, not-pending, unsupported, and uncertain replies", () => {
    const replies: readonly PipeControlResult[] = [
      {
        seat: "eli",
        kind: "answerQuestion",
        status: "answered",
        requestId: "req-1",
        toolUseId: "toolu_1",
        behavior: "allow",
      },
      {
        seat: "eli",
        kind: "answerQuestion",
        status: "not-pending",
        reason: "no pending AskUserQuestion on seat",
      },
      {
        seat: "eli",
        kind: "answerQuestion",
        status: "unsupported",
        reason: "launcher predates pipe-control",
      },
      {
        seat: "eli",
        kind: "answerQuestion",
        status: "uncertain",
        reason: "the answer was still being written to the program when 7000 ms ran out; it may still land",
      },
    ];
    for (const reply of replies) {
      expect(readPipeControlResult(pipeControlResultOf(reply))).toEqual({ ok: true, value: reply });
    }
  });
});

describe("pipeControl results that say what may still take effect", () => {
  test("round-trips an uncertain setModel and a switch a Desktop call may still follow", () => {
    const uncertain: PipeControlResult = {
      seat: "eli",
      kind: "setModel",
      status: "uncertain",
      reason: "writing set_model to the program failed part way; the switch may still take effect",
    };
    // Only status and reason: a reader that predates `uncertain` finds no model, via or persistedInDesktop in it,
    // so it fails to read it rather than mistaking it for a switch.
    expect(pipeControlResultOf(uncertain)).toEqual({
      seat: "eli",
      kind: "setModel",
      status: "uncertain",
      reason: uncertain.reason,
    });
    expect(readPipeControlResult(pipeControlResultOf(uncertain))).toEqual({ ok: true, value: uncertain });

    const mayLand: PipeControlResult = {
      seat: "eli",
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
      seat: "eli",
      kind: "setModel",
      model: "claude-opus-4-6",
      via: "pipe",
      persistedInDesktop: false,
    };
    expect(readPipeControlResult(fromOlderDaemon)).toEqual({
      ok: true,
      value: {
        seat: "eli",
        kind: "setModel",
        model: "claude-opus-4-6",
        via: "pipe",
        isPersistedInDesktop: false,
      },
    });
  });
});
