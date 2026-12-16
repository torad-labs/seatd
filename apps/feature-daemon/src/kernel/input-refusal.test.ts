import { expect, test } from "bun:test";
import { type InputRefusal, type RefusalEffect, refusalEffect } from "./input-refusal.ts";

/*
 * Whether a refused write may be sent again. Only a refusal known before anything was sent, with nothing of the
 * request typed before it, leaves the terminal untouched; every path (keys, submit, messages, queued input) reads the
 * same answer, so none resends what another would call uncertain.
 */

const TABLE: readonly (readonly [reason: InputRefusal, hasTyped: boolean, effect: RefusalEffect])[] = [
  ["holderUnreachable", false, "untyped"],
  ["holderBacklogged", false, "untyped"],
  ["holderDetached", false, "untyped"],
  ["terminalClosed", false, "untyped"],
  ["tooLarge", false, "untyped"],
  ["holderLost", false, "uncertain"],
  ["holderUnreachable", true, "uncertain"],
  ["holderBacklogged", true, "uncertain"],
  ["holderDetached", true, "uncertain"],
  ["terminalClosed", true, "uncertain"],
  ["tooLarge", true, "uncertain"],
  ["holderLost", true, "uncertain"],
];

test.each(TABLE)("a %s refusal after typing=%p leaves the terminal %s", (reason, hasTyped, effect) => {
  expect(refusalEffect(reason, hasTyped)).toBe(effect);
});
