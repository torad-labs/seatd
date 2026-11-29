import { afterEach, describe, expect, test } from "bun:test";
import { createTtyAdapter } from "./tty.adapter.ts";

describe("tty.adapter writeSegment", () => {
  const originalBunWrite = Bun.stdout.write;

  afterEach(() => {
    Bun.stdout.write = originalBunWrite;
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

  test("normal Bun.stdout write does not throw", () => {
    const segment = "ok";
    Bun.stdout.write = (): Promise<number> => Promise.resolve(segment.length);
    const tty = createTtyAdapter();
    expect(() => tty.writeSegment(segment)).not.toThrow();
  });
});
