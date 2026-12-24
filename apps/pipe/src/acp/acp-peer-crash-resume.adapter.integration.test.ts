import { afterAll, test as bunTest, expect } from "bun:test";
import { removeAgyFolder } from "./_acp-fake-agy-control.adapter.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  CRASH_TEST_MS,
  crashedSession,
  INSTRUCTION,
  occurrences,
  PEER_TEXT,
  promptsAfterCrash,
} from "./_acp-peer-crash-scene.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * A real bridge is killed before the foreground tool finishes and the peer user line can be written. The first
 * recovery prompt carries the unconfirmed message once, whether native resume is accepted or refused and with or
 * without a session map. A completed recovery settles that message for its native conversation, not for a new one.
 */

// Ends the bridges a test the runner gave up on left, which its own `finally` never reached.
afterAll(endOwned);

// Each crash opens multiple real bridge/agent pairs. Stagger startup rather than relax the key deadline.
const test: typeof bunTest = bunTest.serial;

test(
  "only completing the recovery prompt settles the peer message, and only for that conversation",
  async () => {
    const { root, receipt } = await crashedSession();
    try {
      const warm = { isResumeTaken: true, hasMap: true };
      const idle = await promptsAfterCrash(root, { ...warm, end: "none" });
      expect(idle.hasSavedMap).toBe(true);
      expect(idle.hasNewSession).toBe(false);
      expect(idle.prompts).toBe("");

      const refused = await promptsAfterCrash(root, { ...warm, end: "failed" });
      expect(refused.hasNewSession).toBe(false);
      expect(refused.frames).toContain("recovery prompt refused");
      expect(refused.prompts).toBe("");

      const first = await promptsAfterCrash(root, warm);
      const second = await promptsAfterCrash(root, warm);
      const cold = await promptsAfterCrash(root, { ...warm, isResumeTaken: false });

      expect(receipt).toMatchObject(wireObject([["status", "delivered"]]));
      expect(first.hasSavedMap).toBe(true);
      expect(first.hasNewSession).toBe(false);
      expect(occurrences(first.prompts, INSTRUCTION)).toBe(0);
      expect(occurrences(first.prompts, PEER_TEXT)).toBe(1);
      expect(second.hasNewSession).toBe(false);
      expect(second.prompts).not.toContain(PEER_TEXT);
      expect(cold.hasNewSession).toBe(true);
      expect(occurrences(cold.prompts, PEER_TEXT)).toBe(1);
    } finally {
      await removeAgyFolder(root);
    }
  },
  CRASH_TEST_MS,
);

test(
  "an owed message survives turns that end with it unread, until one that reads it settles it",
  async () => {
    const { root } = await crashedSession();
    try {
      const warm = { isResumeTaken: true, hasMap: true };
      for (const end of ["killed", "failed"] as const) {
        const pending = await promptsAfterCrash(root, { ...warm, end });
        expect(pending.hasNewSession, end).toBe(false);
        expect(pending.prompts, end).toBe("");
      }
      const completed = await promptsAfterCrash(root, warm);
      expect(completed.hasNewSession).toBe(false);
      expect(occurrences(completed.prompts, PEER_TEXT)).toBe(1);
      expect((await promptsAfterCrash(root, warm)).prompts).not.toContain(PEER_TEXT);
    } finally {
      await removeAgyFolder(root);
    }
  },
  CRASH_TEST_MS,
);

const LONG_PEER_REPETITIONS = 1000;
const LONG_PEER_PREFIX = "abc".repeat(LONG_PEER_REPETITIONS);
const LONG_PEER_TEXT = `${LONG_PEER_PREFIX} ${PEER_TEXT} preserve-this-unique-suffix`;

test.each([
  ["accepted", true],
  ["refused", false],
] as const)(
  "a native resume that was %s hands over the whole long peer message, then a warm resume leaves it settled",
  async (_name, isResumeTaken) => {
    const { root, receipt } = await crashedSession({ peerText: LONG_PEER_TEXT });
    try {
      const first = await promptsAfterCrash(root, { isResumeTaken, hasMap: true });
      const second = await promptsAfterCrash(root, { isResumeTaken: true, hasMap: true });

      expect(receipt).toMatchObject(wireObject([["status", "delivered"]]));
      expect(first.hasSavedMap).toBe(true);
      expect(first.hasNewSession).toBe(!isResumeTaken);
      expect(occurrences(first.prompts, INSTRUCTION)).toBe(instructionsExpected(isResumeTaken));
      expect(occurrences(first.prompts, PEER_TEXT)).toBe(1);
      expect(occurrences(first.prompts, LONG_PEER_TEXT)).toBe(1);
      expect(second.hasNewSession).toBe(false);
      expect(second.prompts).not.toContain("preserve-this-unique-suffix");
      expect(second.prompts).not.toContain(LONG_PEER_PREFIX);
      expect(second.prompts).not.toContain(PEER_TEXT);
    } finally {
      await removeAgyFolder(root);
    }
  },
  CRASH_TEST_MS,
);

/** How many times the user's own instruction is sent again: never to a conversation `agy` already acted in. */
function instructionsExpected(isResumeTaken: boolean): 0 | 1 {
  if (isResumeTaken) {
    return 0;
  }
  return 1;
}

test.each([
  ["agy refuses the resume and the session map is gone", { isResumeTaken: false, hasMap: false }],
  ["agy takes the resume and the session map is gone", { isResumeTaken: true, hasMap: false }],
] as const)(
  "without a map, the first recovery prompt includes the delivered peer message once when %s",
  async (_how, opened) => {
    const { root, receipt } = await crashedSession();
    try {
      const after = await promptsAfterCrash(root, opened);

      expect(receipt).toMatchObject(wireObject([["status", "delivered"]]));
      expect(after.hasSavedMap).toBe(true);
      expect(after.hasNewSession).toBe(!opened.isResumeTaken);
      expect(occurrences(after.prompts, PEER_TEXT)).toBe(1);
      // A fresh conversation is handed the whole story; one `agy` took back already acted on the instruction.
      expect(occurrences(after.prompts, INSTRUCTION)).toBe(instructionsExpected(opened.isResumeTaken));
    } finally {
      await removeAgyFolder(root);
    }
  },
  CRASH_TEST_MS,
);

test(
  "a resume agy takes is handed the message although a reply flush wrote the cursor past it",
  async () => {
    const { root } = await crashedSession();
    try {
      const after = await promptsAfterCrash(root, {
        isResumeTaken: true,
        hasMap: true,
        hasFlushedCursor: true,
      });

      expect(occurrences(after.prompts, PEER_TEXT)).toBe(1);
      expect(after.hasNewSession).toBe(false);
    } finally {
      await removeAgyFolder(root);
    }
  },
  CRASH_TEST_MS,
);

test(
  "a read seen in agy's transcript prevents a second handoff although the turn it was read in never ended",
  async () => {
    const { root } = await crashedSession({ isRead: true });
    try {
      const after = await promptsAfterCrash(root, { isResumeTaken: true, hasMap: true });

      expect(after.hasNewSession).toBe(false);
      expect(after.prompts).not.toContain(PEER_TEXT);
    } finally {
      await removeAgyFolder(root);
    }
  },
  CRASH_TEST_MS,
);
