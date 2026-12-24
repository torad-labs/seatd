import { expect, test } from "bun:test";
import { refusalEffect } from "./input-refusal.ts";

/*
 * Whether a refused write may be sent again. Only a refusal known before anything was sent, with nothing of the
 * request typed before it, leaves the terminal untouched. The paths that read this answer (keys, submit, messages,
 * queued input) are pinned by their own refusal tests.
 */

test("a refused write is safe to send again only when nothing was typed before it and the handoff itself did not fail", () => {
  for (const reason of [
    "holderUnreachable",
    "holderBacklogged",
    "holderDetached",
    "terminalClosed",
    "tooLarge",
  ] as const) {
    expect(refusalEffect(reason, false), reason).toBe("untyped");
    expect(refusalEffect(reason, true), reason).toBe("uncertain");
  }
  expect(refusalEffect("holderLost", false)).toBe("uncertain");
  expect(refusalEffect("holderLost", true)).toBe("uncertain");
});
