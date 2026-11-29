import { describe, expect, test } from "bun:test";
import { type Attached, inSession } from "./_attach-fixture.ts";
import { createFakeTerminal, until } from "./_fake-terminal.ts";
import { type AttachEnd, STREAM_ENDED_BY_DAEMON } from "./attach-end.policy.ts";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";

/**
 * How an attach session ends, and what it leaves behind: the attach against the real client over a real
 * unix socket, with the daemon and the operator's terminal as the two stand-in edges
 * (`_attach-fixture.ts`).
 */

const ESC = "\u001b";

describe("read-only viewers", () => {
  test(
    "shows live output, drops input and held prefixes, and preserves local detach",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isReadOnly: true });
      daemon.output("still visible");
      await until(() => tty.written.includes("still visible"), "the viewer's live output");
      tty.type("do not type this\r\u0001");
      tty.type("d");
      expect(await ending).toEqual({ cause: "detached" });
      expect(daemon.writes).toEqual([]);
      expect(tty.isRaw).toBe(false);
    }),
  );

  test(
    "on raw transport, sends the seat no mouse report and still detaches locally",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isViewport: false, isReadOnly: true });
      tty.type(`${ESC}[<64;10;5M\u0001d`);
      expect(await ending).toEqual({ cause: "detached" });
      expect(daemon.writes).toEqual([]);
      expect(tty.isRaw).toBe(false);
    }),
  );
});

describe("how an attach ends", () => {
  test(
    "the daemon closing the connection without an exit is a disconnect: the seat's modes are put back and raw mode stays on for the reconnect",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      expect(tty.isRaw).toBe(true);
      daemon.drop();
      expect(await ending).toEqual({ cause: "disconnected", detail: "the daemon closed the connection" });
      expect(tty.written.at(-1)).toBe(TERMINAL_RESTORE);
      expect(tty.isRaw).toBe(true);
    }),
  );

  test(
    "a connection that fails names its own failure in the lost line",
    inSession(async (attach) => {
      const { daemon, ending } = await attach();
      daemon.sendMalformed();
      expect(await ending).toEqual({ cause: "lost", detail: "seatd sent a malformed frame" });
    }),
  );

  test(
    "an exit event says the seat exited",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(tty.isRaw).toBe(false);
    }),
  );

  test(
    "an exit without an exit code is the daemon dropping the stream, a lost attach and never a seat exit",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      daemon.streamEnded();
      expect(await ending).toEqual({ cause: "lost", detail: STREAM_ENDED_BY_DAEMON });
      expect(tty.isRaw).toBe(false);
    }),
  );

  test(
    "output drawn before the exit reaches the terminal, and another seat's output never does",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      daemon.output("not yours", "agent-2");
      daemon.output("hello");
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(tty.written).toEqual(["hello", TERMINAL_RESTORE]);
    }),
  );
});

describe("the detach chord and the signals that stop the process", () => {
  test(
    "the detach chord detaches",
    inSession(async (attach) => {
      const { tty, ending } = await attach();
      tty.type("\u0001d");
      expect(await ending).toEqual({ cause: "detached" });
      expect(tty.isRaw).toBe(false);
    }),
  );

  test(
    "a signal that stops the process detaches and puts the terminal back",
    inSession(async (attach) => {
      const { tty, ending } = await attach();
      tty.signal();
      expect(await ending).toEqual({ cause: "detached" });
      expect(tty.isRaw).toBe(false);
    }),
  );

  test(
    "the session holds the signals that stop the process only while it runs",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      expect(tty.isHoldingSignals).toBe(true);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(tty.isHoldingSignals).toBe(false);
    }),
  );

  test(
    "a bare prefix held when a signal ends the session still reaches the seat",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      tty.type("\u0001");
      tty.signal();
      expect(await ending).toEqual({ cause: "detached" });
      await until(() => daemon.writes.length === 1, "the held prefix");
      expect(daemon.writes[0]?.bytes).toBe("\u0001");
    }),
  );
});

interface Ending {
  readonly name: string;
  end(attached: Attached): void;
  readonly cause: AttachEnd["cause"];
  /** Only a disconnect keeps raw mode on, because the attach goes on to reconnect. */
  readonly isRawAfter?: boolean;
}

const ENDINGS: readonly Ending[] = [
  { name: "the detach chord", end: ({ tty }: Attached): void => tty.type("\u0001d"), cause: "detached" },
  { name: "a signal", end: ({ tty }: Attached): void => tty.signal(), cause: "detached" },
  { name: "the seat's exit", end: ({ daemon }: Attached): void => daemon.exit(), cause: "seat-exited" },
  {
    name: "a dropped connection",
    end: ({ daemon }: Attached): void => daemon.drop(),
    cause: "disconnected",
    isRawAfter: true,
  },
  {
    name: "the daemon ending the stream",
    end: ({ daemon }: Attached): void => daemon.streamEnded(),
    cause: "lost",
  },
];

describe("the terminal put back", () => {
  for (const ending of ENDINGS) {
    test(
      `${ending.name} puts the terminal back, last of all, before the session returns`,
      inSession(async (attach) => {
        const attached = await attach();
        attached.daemon.output(`seat${ESC}[?1049h${ESC}[?25l${ESC}[31m`);
        await until(() => attached.tty.written.length === 1, "the seat's output");
        ending.end(attached);
        expect((await attached.ending).cause).toBe(ending.cause);
        expect(attached.tty.written.at(-1)).toBe(TERMINAL_RESTORE);
        expect(attached.tty.written.filter((segment) => segment === TERMINAL_RESTORE)).toHaveLength(1);
        expect(attached.tty.isRaw).toBe(ending.isRawAfter === true);
      }),
    );
  }

  test("the restore puts back attributes, a visible cursor, the mouse, the scroll region and the screen, and leaves the cursor where it was", () => {
    // Saved first and restored after the two that move it, then the attributes the restore brought back are reset.
    expect(TERMINAL_RESTORE.startsWith(`${ESC}7${ESC}[r`)).toBe(true);
    for (const mode of ["1006", "1015", "1005", "1003", "1002", "1000", "1049"]) {
      expect(TERMINAL_RESTORE).toContain(`${ESC}[?${mode}l`);
    }
    // The line state a raw seat leaves comes after the cursor restore, which brings back the seat's character sets.
    const lineState = `${ESC}[?2026l${ESC}[?7h${ESC}[4l${ESC}(B\u000f${ESC}[0 q`;
    expect(TERMINAL_RESTORE.endsWith(`${ESC}8${ESC}[?2004l${lineState}${ESC}[0m${ESC}[?25h`)).toBe(true);
  });

  test("the restore empties the kitty keyboard stack on the seat's screen and on the normal one, and resets modifyOtherKeys", () => {
    const [onSeatScreen, onNormalScreen] = TERMINAL_RESTORE.split(`${ESC}[?1049l`);
    expect(onSeatScreen).toContain(`${ESC}[<99u`);
    expect(onNormalScreen).toContain(`${ESC}[<99u`);
    expect(onSeatScreen).toContain(`${ESC}[>4m`);
  });

  test(
    "a terminal that cannot be written to is a lost attach",
    inSession(async (attach) => {
      const tty = createFakeTerminal({ writeError: new Error("EPIPE: broken pipe, write") });
      const { daemon, ending } = await attach({ tty });
      daemon.output("hello");
      expect(await ending).toEqual({
        cause: "lost",
        detail: "terminal write failed: EPIPE: broken pipe, write",
      });
      expect(tty.isRaw).toBe(false);
    }),
  );
});
