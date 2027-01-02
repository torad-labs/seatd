import { expect, test } from "bun:test";
import { parseJsonRecordLine } from "../../acp/acp-json.policy.ts";

import { directLines } from "../../stream/direct-lines.service.ts";

import { decodeLine } from "./_desktop-stdio.adapter.ts";

const LIMIT = 0xff;

test("incomplete, malformed, invalid UTF-8 and split records stay separate", async () => {
  const faults: string[] = [];
  const frames: unknown[] = [];
  async function* parts(): AsyncGenerator<Uint8Array, void, unknown> {
    const encoded = new TextEncoder().encode(`${JSON.stringify({ a: "🧪" })}\n{malformed}\n`);
    await Promise.resolve();
    for (const byte of encoded) {
      yield new Uint8Array([byte]);
    }
    yield Uint8Array.of(LIMIT, 10);
    yield new TextEncoder().encode('{"b":true}\n{"c":true}');
  }
  for await (const line of directLines(parts(), (reason) => {
    faults.push(reason);
  })) {
    frames.push(parseJsonRecordLine(line));
  }
  expect(decodeLine("{malformed}").kind).toBe("invalid");
  expect(frames).toEqual([{ a: "🧪" }, undefined, { b: true }]);
  expect(faults).toEqual(["encoding", "truncated"]);
});
