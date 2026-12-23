import { afterEach, describe, expect, test } from "bun:test";
import { createTtyAdapter } from "./tty.adapter.ts";
import { createOutputQueue } from "./tty-output.adapter.ts";

describe("tty.adapter writeSegment", () => {
  const originalBunWrite = Bun.stdout.write;

  afterEach(() => {
    Bun.stdout.write = originalBunWrite;
  });

  test("only bytes beyond the high-water mark block, and draining releases the full allowance", async () => {
    const first = Promise.withResolvers<number>();
    const output: string[] = [];
    Bun.stdout.write = (segment: unknown): Promise<number> => {
      output.push(String(segment));
      return first.promise;
    };
    const tty = createOutputQueue({ highWater: 2, isErrorTty: false });
    expect(tty.writeSegment("ab")).toBe(true);
    expect(tty.writeSegment("c")).toBe(false);
    await Promise.resolve();
    expect(output).toEqual(["ab"]);
    first.resolve(2);
    await tty.drained();
    expect(output).toEqual(["ab", "c"]);
    expect(tty.writeSegment("de")).toBe(true);
    await tty.drained();
  });

  test("propagates synchronous EPIPE from Bun.stdout.write", () => {
    const epipe = Object.assign(new Error("EPIPE: broken pipe, write"), {
      code: "EPIPE",
      errno: -32,
    });
    Bun.stdout.write = (): never => {
      throw epipe;
    };
    const tty = createTtyAdapter();
    expect(() => tty.writeSegment("hello")).toThrow(epipe);
  });
});
