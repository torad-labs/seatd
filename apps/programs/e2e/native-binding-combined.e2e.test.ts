import { expect, test } from "bun:test";
import { combined } from "./_native-binding-combined.ts";

const TIMEOUT_MS = 150_000;

test(
  "one program restarts during an ACP prompt, replaces a key and drains before the other client exits",
  async () => {
    expect(await combined()).toBe("reviewed");
  },
  TIMEOUT_MS,
);
