import { describe, expect, test } from "bun:test";
import { parseAttachInvocation } from "./args.policy.ts";

describe("seatd-attach transport", () => {
  test("defaults to raw while --raw remains compatible and --safe stays opt-in", () => {
    expect(parseAttachInvocation(["bun", "seatd-attach", "builder-a"])).toEqual({
      seat: "builder-a",
      isRawTransport: true,
      isSafeRender: false,
    });
    expect(parseAttachInvocation(["bun", "seatd-attach", "--raw", "builder-a"])).toEqual({
      seat: "builder-a",
      isRawTransport: true,
      isSafeRender: false,
    });
    expect(parseAttachInvocation(["bun", "seatd-attach", "--safe", "builder-a"])).toEqual({
      seat: "builder-a",
      isRawTransport: true,
      isSafeRender: true,
    });
  });
});
