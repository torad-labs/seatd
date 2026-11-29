import { describe, expect, test } from "bun:test";
import { inSession } from "./_attach-fixture.ts";
import { until } from "./_fake-terminal.ts";
import { DETACH_PREFIX_WAIT_MS } from "./detach-gate.policy.ts";

/**
 * The detach chord as an operator types it into an attach, against the real client over a real unix socket
 * with the daemon and the operator's terminal as the two stand-in edges (`_attach-fixture.ts`): the prefix
 * held for its key, the chord typed at a person's pace, and the prefix in the form a terminal reports it once
 * a program in the seat asked for the kitty keyboard protocol.
 */

/** Ctrl-A as kitty reports it once a program in the seat asks for its keyboard protocol, as Claude Code does. */
const KITTY_CTRL_A = "\u001b[97;5u";
/** A person's pause between letting go of Ctrl-A and pressing d, with a busy terminal's delay on top. */
const A_PERSONS_BEAT_MS = 700;
/** Time enough for every wait the session sets to have run out, the detach prefix's the longest. */
const WELL_PAST_THE_WAITS_MS: number = DETACH_PREFIX_WAIT_MS * 2;

describe("a bare detach prefix", () => {
  test(
    "a bare prefix the detach key does not follow within the wait is typed into the seat",
    inSession(async (attach) => {
      const { daemon, tty, ending, timers } = await attach();
      tty.type("\u0001");
      timers.advance(DETACH_PREFIX_WAIT_MS);
      await until(() => daemon.writes.length === 1, "the held prefix");
      expect(daemon.writes[0]?.bytes).toBe("\u0001");
      // The wait is over, so a later d is a key for the seat and never a detach.
      tty.type("d");
      await until(() => daemon.writes.length === 2, "the d");
      expect(daemon.writes[1]?.bytes).toBe("d");
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );

  test(
    "a bare prefix is still held just before the wait ends, and goes with the next key when that is not the detach key",
    inSession(async (attach) => {
      const { daemon, tty, ending, timers } = await attach();
      tty.type("\u0001");
      timers.advance(DETACH_PREFIX_WAIT_MS - 1);
      tty.type("x");
      await until(() => daemon.writes.length === 1, "the prefix and the key");
      expect(daemon.writes.map((write) => write.bytes)).toEqual(["\u0001x"]);
      timers.advance(WELL_PAST_THE_WAITS_MS);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(daemon.writes.map((write) => write.bytes)).toEqual(["\u0001x"]);
    }),
  );
});

describe("a detach prefix kitty reports", () => {
  test(
    "reaches the seat as the report it came as when no detach key follows within the wait",
    inSession(async (attach) => {
      const { daemon, tty, ending, timers } = await attach();
      tty.type(KITTY_CTRL_A);
      timers.advance(DETACH_PREFIX_WAIT_MS);
      await until(() => daemon.writes.length === 1, "the held prefix");
      expect(daemon.writes[0]?.bytes).toBe(KITTY_CTRL_A);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );
});

describe("the detach key after the prefix", () => {
  test(
    "the detach key within the wait detaches, and the wait running out after it sends nothing",
    inSession(async (attach) => {
      const { daemon, tty, ending, timers } = await attach();
      tty.type("\u0001");
      timers.advance(DETACH_PREFIX_WAIT_MS - 1);
      tty.type("d");
      expect(await ending).toEqual({ cause: "detached" });
      timers.advance(WELL_PAST_THE_WAITS_MS);
      expect(daemon.writes).toEqual([]);
    }),
  );

  test(
    "Ctrl-A as kitty reports it, then d a person's beat later, detaches with nothing sent",
    inSession(async (attach) => {
      const { daemon, tty, ending, timers } = await attach();
      tty.type(KITTY_CTRL_A);
      timers.advance(A_PERSONS_BEAT_MS);
      tty.type("d");
      expect(await ending).toEqual({ cause: "detached" });
      timers.advance(WELL_PAST_THE_WAITS_MS);
      expect(daemon.writes).toEqual([]);
    }),
  );

  test(
    "keys typed after the chord are not sent",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      tty.type("\u0001d\u001b");
      tty.type("should-not-send");
      expect(await ending).toEqual({ cause: "detached" });
      expect(daemon.writes).toEqual([]);
    }),
  );
});
