import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { inSession } from "./_attach-fixture.ts";
import { until } from "./_fake-terminal.ts";
import { bytesOfWrite, type StandInDaemon } from "./_stand-in-daemon.ts";
import { DETACH_WRITE_WAIT_MS } from "./attach-session.service.ts";
import { DETACH_PREFIX_WAIT_MS } from "./detach-gate.policy.ts";

/**
 * The keys an operator types, and where they go: the attach against the real client over a real unix
 * socket, with the daemon and the operator's terminal as the two stand-in edges (`_attach-fixture.ts`).
 */

/** A short real wait: a daemon's late answer, or a beat in which a session that should do nothing can be seen to. */
const SHORT_WAIT_MS = 20;
const ESCAPE_BYTE = 27;
const MOUSE_LITERAL_WAIT_MS = 35;

/** Time enough for every wait the session sets to have run out, the detach prefix's the longest. */
const WELL_PAST_THE_WAITS_MS: number = DETACH_PREFIX_WAIT_MS * 2;

const refusal = (reason: string): JsonValue => ({ ok: false, error: "UNKNOWN_SEAT", reason });

function inputOf(daemon: StandInDaemon): string {
  return daemon.writes.map((write) => new TextDecoder().decode(bytesOfWrite(write))).join("");
}

for (const segments of [["\u0001\u001b"], ["\u0001", "\u001b"]]) {
  test(
    `a detach prefix followed by Escape in ${segments.length} reads keeps its byte order across timers`,
    inSession(async (attach) => {
      const { daemon, tty, ending, timers } = await attach();
      daemon.output("ready", undefined, { viewportInput: { col: 50, row: 30, mouseEncoding: "sgr" } });
      await until(() => tty.written.join("").includes("ready"), "the viewport input stamp");
      tty.type("\u001b[<0;2;3M");
      await until(() => inputOf(daemon) === "\u001b[<0;52;33M", "the stamped mouse receipt");
      for (const segment of segments) {
        tty.type(segment);
      }
      timers.advance(MOUSE_LITERAL_WAIT_MS);
      await until(() => daemon.writes.length > 1, "the delayed literal input");
      expect(inputOf(daemon)).toBe("\u001b[<0;52;33M\u0001\u001b");
      timers.advance(DETACH_PREFIX_WAIT_MS);
      tty.type("d");
      await until(() => inputOf(daemon).endsWith("d"), "the following ordinary d key");
      expect(inputOf(daemon)).toBe("\u001b[<0;52;33M\u0001\u001bd");
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );
}

test(
  "ending an attach releases its held prefix before a delayed Escape",
  inSession(async (attach) => {
    const { daemon, tty, ending } = await attach();
    daemon.output("ready", undefined, { viewportInput: { col: 50, row: 30, mouseEncoding: "sgr" } });
    await until(() => tty.written.join("").includes("ready"), "the viewport input stamp");
    tty.type("\u001b[<0;2;3M");
    await until(() => inputOf(daemon) === "\u001b[<0;52;33M", "the stamped mouse receipt");
    tty.type("\u0001\u001b");
    tty.signal();
    expect(await ending).toEqual({ cause: "detached" });
    await until(() => daemon.writes.length > 1, "the final held input");
    expect(inputOf(daemon)).toBe("\u001b[<0;52;33M\u0001\u001b");
  }),
);

describe("viewport mouse coordinates", () => {
  test(
    "viewport mouse targets follow the paint actually shown, across split stdin reads",
    inSession(async (attach) => {
      const { daemon, tty, ending, timers } = await attach();
      daemon.output("cropped", undefined, { viewportInput: { col: 50, row: 30, mouseEncoding: "sgr" } });
      await until(() => tty.written.join("").includes("cropped"), "the cropped paint");
      tty.type("\u001b[<0;2;");
      timers.advance(WELL_PAST_THE_WAITS_MS);
      daemon.output("new paint", undefined, { viewportInput: { col: 0, row: 0, mouseEncoding: "sgr" } });
      await until(() => tty.written.join("").includes("new paint"), "the next paint");
      tty.type("3M");
      await until(() => daemon.writes.length === 1, "the completed mouse report");
      expect(bytesOfWrite(daemon.writes[0] ?? { bytes: "", encoding: undefined })).toEqual(
        new TextEncoder().encode("\u001b[<0;52;33M"),
      );
      tty.type("\u001b");
      timers.advance(WELL_PAST_THE_WAITS_MS);
      await until(() => daemon.writes.length === 2, "the standalone Escape key");
      expect(bytesOfWrite(daemon.writes[1] ?? { bytes: "", encoding: undefined })).toEqual(
        Uint8Array.of(ESCAPE_BYTE),
      );
      daemon.exit();
      await ending;
    }),
  );
});

test(
  "a paste split across input timeouts remains literal and later mouse clicks still translate",
  inSession(async (attach) => {
    const { daemon, tty, ending, timers } = await attach();
    daemon.output("paint", undefined, { viewportInput: { col: 50, row: 30, mouseEncoding: "sgr" } });
    await until(() => tty.written.join("").includes("paint"), "the cropped paint");
    tty.type("\u001b[20");
    timers.advance(WELL_PAST_THE_WAITS_MS);
    await until(() => inputOf(daemon) === "\u001b[20", "the opening paste prefix");
    tty.type("0~\u001b[<0;2;3M\u001b[20");
    timers.advance(WELL_PAST_THE_WAITS_MS);
    await until(() => inputOf(daemon).includes("\u001b[<0;2;3M\u001b[20"), "the closing paste prefix");
    tty.type("1~\u001b[<0;2;3M");
    await until(
      () => inputOf(daemon).endsWith("\u001b[<0;52;33M"),
      "the completed paste and later mouse click",
    );
    expect(inputOf(daemon)).toBe(
      ["\u001b[200~", "\u001b[<0;2;3M", "\u001b[201~", "\u001b[<0;52;33M"].join(""),
    );
    daemon.exit();
    await ending;
  }),
);

test(
  "mouse clicks wait for a complete paint and terminal drain while ordinary keys remain live",
  inSession(async (attach) => {
    const { daemon, tty, ending } = await attach();
    daemon.output("first piece", undefined, { viewportPaint: "start" });
    await until(() => tty.written.join("").includes("first piece"), "the first paint piece");
    tty.type("\u001b[<0;2;3Mx");
    await until(() => inputOf(daemon) === "x", "the ordinary key during painting");
    tty.stall();
    daemon.output("last piece", undefined, {
      viewportPaint: "end",
      viewportInput: { col: 50, row: 30, mouseEncoding: "sgr" },
    });
    await until(() => tty.written.join("").includes("last piece"), "the final queued paint piece");
    tty.type("\u001b[<0;2;3Mx");
    await until(() => inputOf(daemon) === "xx", "the ordinary key while the terminal is behind");
    expect(inputOf(daemon)).toBe("xx");
    tty.catchUp();
    await Bun.sleep(SHORT_WAIT_MS);
    tty.type("\u001b[<0;2;3M");
    await until(() => inputOf(daemon).endsWith("\u001b[<0;52;33M"), "the click after the terminal caught up");
    expect(inputOf(daemon)).toBe("xx\u001b[<0;52;33M");
    daemon.exit();
    await ending;
  }),
);

describe("keys typed into the seat", () => {
  test(
    "a refused write is a lost attach that names the refusal",
    inSession(async (attach) => {
      const { tty, ending } = await attach({ daemon: { answerWrite: () => refusal("no such seat") } });
      tty.type("hello");
      expect(await ending).toEqual({ cause: "lost", detail: "write failed: UNKNOWN_SEAT: no such seat" });
    }),
  );

  test(
    "the keys before the chord are delivered, then the session detaches",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      tty.type("hello\u0001d");
      expect(await ending).toEqual({ cause: "detached" });
      expect(daemon.writes.map((write) => write.bytes)).toEqual(["hello"]);
    }),
  );

  test(
    "a write refused after the chord was typed makes the detach a lost attach",
    inSession(async (attach) => {
      const { tty, ending } = await attach({
        daemon: {
          answerWrite: async () => {
            await Bun.sleep(SHORT_WAIT_MS);
            return refusal("gone");
          },
        },
      });
      tty.type("hello\u0001d");
      expect(await ending).toEqual({ cause: "lost", detail: "write failed: UNKNOWN_SEAT: gone" });
    }),
  );
});

describe("a detach while the daemon does not answer", () => {
  test(
    "a daemon that keeps the connection and never answers the keys before the chord still lets the detach through",
    inSession(async (attach) => {
      const { daemon, tty, ending, timers } = await attach({
        daemon: { answerWrite: () => new Promise<JsonValue>(() => undefined) },
      });
      let isEnded = false;
      let unexpectedError: unknown;
      void ending.then(
        () => {
          isEnded = true;
        },
        (error: unknown) => {
          unexpectedError = error;
        },
      );
      tty.type("hello\u0001d");
      await until(() => daemon.writes.length === 1, "the keys before the chord");
      timers.advance(DETACH_WRITE_WAIT_MS - 1);
      await Bun.sleep(SHORT_WAIT_MS);
      expect(isEnded).toBe(false);
      expect(unexpectedError).toBeUndefined();
      timers.advance(1);
      expect(await ending).toEqual({ cause: "detached" });
      expect(daemon.writes.map((write) => write.bytes)).toEqual(["hello"]);
    }),
  );

  test(
    "a connection that dies under a write before the chord still detaches, and never turns into a reconnect",
    inSession(async (attach) => {
      let daemon: StandInDaemon | undefined;
      const attached = await attach({
        daemon: {
          answerWrite: () => {
            daemon?.drop();
            return new Promise<JsonValue>(() => undefined);
          },
        },
      });
      ({ daemon } = attached);
      attached.tty.type("world\u0001d");
      expect(await attached.ending).toEqual({ cause: "detached" });
    }),
  );
});
