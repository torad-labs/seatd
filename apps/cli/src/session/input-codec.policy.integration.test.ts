import { expect, test } from "bun:test";
import { inSession } from "./_attach-fixture.ts";
import { until } from "./_fake-terminal.ts";
import { bytesOfWrite } from "./_stand-in-daemon.ts";

/** "é" and "é!" in UTF-8, which a terminal read can cut inside the é. */
const E_ACUTE = new TextEncoder().encode("é");
const E_ACUTE_AND_BANG = new TextEncoder().encode("é!");

test(
  "a split character reaches the seat byte-for-byte in binary mode and as one complete character on older daemons",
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
    const legacy = await attach({ daemon: { writeEncodings: [] } });
    legacy.tty.type(E_ACUTE.slice(0, 1));
    legacy.tty.type(E_ACUTE.slice(1));
    await until(() => legacy.daemon.writes.length === 1, "the UTF-8 write");
    expect(legacy.daemon.writes).toEqual([{ bytes: "é", encoding: undefined }]);
    legacy.tty.type("\u0001d");
    expect(await legacy.ending).toEqual({ cause: "detached" });
  }),
);
