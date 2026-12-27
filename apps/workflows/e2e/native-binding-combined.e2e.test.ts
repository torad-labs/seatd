import { expect, test } from "bun:test";
import { PEER } from "./_native-binding-cli.ts";
import { combined } from "./_native-binding-combined.ts";

const TIMEOUT_MS = 150_000;

test(
  "one program restarts during an ACP prompt, replaces a key and drains before the other client exits",
  async () => {
    const result = await combined({
      agent: [process.execPath, PEER, "paused"],
      provider: [process.execPath, PEER, "lines"],
    });
    expect(result.summary).toBe("reviewed");
  },
  TIMEOUT_MS,
);
