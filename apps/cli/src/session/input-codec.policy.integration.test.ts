import { describe, expect, test } from "bun:test";
import { inSession } from "./_attach-fixture.ts";
import { until } from "./_fake-terminal.ts";
import { bytesOfWrite } from "./_stand-in-daemon.ts";

/** "é" and "é!" in UTF-8, which a terminal read can cut inside the é. */
const E_ACUTE = new TextEncoder().encode("é");
const E_ACUTE_AND_BANG = new TextEncoder().encode("é!");

describe("keys as the bytes the terminal sent", () => {
  test(
    "a character split across two reads reaches the seat as its exact bytes",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach();
      tty.type(E_ACUTE_AND_BANG.slice(0, 1));
      tty.type(E_ACUTE_AND_BANG.slice(1));
      await until(() => daemon.writes.length === 2, "both writes");
      expect(daemon.writes.every((write) => write.encoding === "latin1")).toBe(true);
      const delivered = daemon.writes.flatMap((write) => [...bytesOfWrite(write)]);
      expect(new TextDecoder().decode(Uint8Array.from(delivered))).toBe("é!");
      tty.type("\u0001d");
      expect(await ending).toEqual({ cause: "detached" });
    }),
  );

  test(
    "a daemon that advertises no write encoding still gets a split character whole, as text",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ daemon: { writeEncodings: [] } });
      tty.type(E_ACUTE.slice(0, 1));
      tty.type(E_ACUTE.slice(1));
      await until(() => daemon.writes.length === 1, "the write");
      expect(daemon.writes).toEqual([{ bytes: "é", encoding: undefined }]);
      tty.type("\u0001d");
      expect(await ending).toEqual({ cause: "detached" });
    }),
  );
});
