import { describe, expect, test } from "bun:test";
import { type Attached, inSession } from "./_attach-fixture.ts";
import { createFakeTerminal, until } from "./_fake-terminal.ts";
import type { RecordedResize } from "./_stand-in-daemon.ts";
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
    "losing the stream during a viewport resize neither forwards held input nor reports a refusal",
    inSession(async (attach) => {
      const pending = Promise.withResolvers<{ ok: true; result: Record<string, never> }>();
      const width = 90;
      const { daemon, tty, ending, reports } = await attach({
        isReadOnly: true,
        daemon: {
          answerResize: ({ cols }: RecordedResize) => {
            if (cols === width) {
              return pending.promise;
            }
            return { ok: true, result: {} };
          },
        },
      });
      daemon.output("still visible");
      await until(() => tty.written.includes("still visible"), "the viewer's live output");
      tty.type("held\r\u0001");
      tty.resize({ cols: width, rows: 24 });
      await until(() => daemon.resizes.some((resize) => resize.cols === width), "the pending resize");
      daemon.drop();
      expect(await ending).toEqual({ cause: "disconnected", detail: "the daemon closed the connection" });
      expect(daemon.writes).toEqual([]);
      expect(reports).toEqual([]);
      expect(tty.isRaw).toBe(true);
    }),
  );

  test(
    "on raw transport, sends the seat no mouse report and still detaches locally",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isViewport: false, isReadOnly: true });
      tty.type(`${ESC}[<64;10;5Mdo not type this\r\u0001`);
      tty.type("d");
      expect(await ending).toEqual({ cause: "detached" });
      expect(daemon.writes).toEqual([]);
      expect(tty.isRaw).toBe(false);
    }),
  );
});

interface Ending {
  readonly name: string;
  end(attached: Attached): void;
  readonly expected: AttachEnd;
  readonly forwarded?: readonly string[];
  /** Only a disconnect keeps raw mode on, because the attach goes on to reconnect. */
  readonly isRawAfter?: boolean;
}

const ENDINGS: readonly Ending[] = [
  {
    name: "the detach chord",
    end: ({ tty }: Attached): void => tty.type("hello\u0001d"),
    forwarded: ["hello"],
    expected: { cause: "detached" },
  },
  {
    name: "a signal with a pending prefix",
    end: ({ tty }: Attached): void => {
      tty.type("\u0001");
      tty.signal();
    },
    forwarded: ["\u0001"],
    expected: { cause: "detached" },
  },
  {
    name: "the seat's exit",
    end: ({ daemon }: Attached): void => {
      daemon.output("hello");
      daemon.exit();
    },
    expected: { cause: "seat-exited" },
  },
  {
    name: "a dropped connection",
    end: ({ daemon }: Attached): void => daemon.drop(),
    expected: { cause: "disconnected", detail: "the daemon closed the connection" },
    isRawAfter: true,
  },
  {
    name: "a malformed frame",
    end: ({ daemon }: Attached): void => daemon.sendMalformed(),
    expected: { cause: "lost", detail: "seatd sent a malformed frame" },
  },
  {
    name: "the daemon ending the stream",
    end: ({ daemon }: Attached): void => daemon.streamEnded(),
    expected: { cause: "lost", detail: STREAM_ENDED_BY_DAEMON },
  },
];

describe("the terminal put back", () => {
  for (const ending of ENDINGS) {
    test(
      `${ending.name} puts the terminal back, last of all, before the session returns`,
      inSession(async (attach) => {
        const attached = await attach();
        const screen = `seat${ESC}[?1049h${ESC}[?25l${ESC}[31m`;
        attached.daemon.output("not yours", "agent-2");
        attached.daemon.output(screen);
        await until(() => attached.tty.written.length === 1, "the seat's output");
        expect(attached.tty.isRaw).toBe(true);
        expect(attached.tty.isHoldingSignals).toBe(true);
        ending.end(attached);
        expect(await attached.ending).toEqual(ending.expected);
        expect(attached.tty.isHoldingSignals).toBe(false);
        const shown = [screen];
        if (ending.expected.cause === "seat-exited") {
          shown.push("hello");
        }
        expect(attached.tty.written).toEqual([...shown, TERMINAL_RESTORE]);
        if (ending.forwarded !== undefined) {
          await until(() => attached.daemon.writes.length > 0, "keys held at detach");
        }
        expect(attached.daemon.writes.map((write) => write.bytes)).toEqual([...(ending.forwarded ?? [])]);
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
    // Keyboard protocol state belongs to each screen independently.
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
