import { describe, expect, test } from "bun:test";
import { environmentIn, MAX_ENVIRONMENT_BYTES } from "./process-args.ts";

/*
 * How a process's argument area, as KERN_PROCARGS2 copies it, becomes its environment, over areas this test writes in
 * that layout: argc, the executable's path padded with NULs, the arguments, the environment, an empty string, then the
 * kernel's own strings.
 */

const ARGC_BYTES = 4;

/** An area holding these arguments and environment entries, and the kernel's strings after them. */
function area(parts: { readonly argv: readonly string[]; readonly env: readonly string[] }): Uint8Array {
  const argc = new Uint8Array(ARGC_BYTES);
  new DataView(argc.buffer).setInt32(0, parts.argv.length, true);
  const strings = [
    "/usr/local/bin/program\0\0\0\0",
    ...parts.argv.map((argument) => `${argument}\0`),
    ...parts.env.map((entry) => `${entry}\0`),
    "\0",
    "ptr_munge=1\0",
    "executable_file=0x1\0",
  ].join("");
  const text = new TextEncoder().encode(strings);
  const bytes = new Uint8Array(argc.length + text.length);
  bytes.set(argc);
  bytes.set(text, argc.length);
  return bytes;
}

describe("an environment from a process's argument area", () => {
  test("each name asked is its first value, undefined when absent, and the kernel's strings are not variables", () => {
    const read = environmentIn(area({ argv: ["program", "A=not-a-variable"], env: ["A=1", "B=2", "A=3"] }), [
      "A",
      "C",
      "ptr_munge",
    ]);
    expect(read).toEqual({
      kind: "variables",
      variables: new Map([
        ["A", "1"],
        ["C", undefined],
        ["ptr_munge", undefined],
      ]),
    });
  });

  test("an area that ends at its last argument holds none, which is never a variable read as absent", () => {
    expect(environmentIn(area({ argv: ["sleep", "600"], env: [] }), ["A"])).toEqual({ kind: "none" });
  });

  test("an environment past the contract's bound is too long, and an area cut short is malformed", () => {
    const long = `A=${"x".repeat(MAX_ENVIRONMENT_BYTES)}`;
    expect(environmentIn(area({ argv: ["program"], env: [long] }), ["A"])).toEqual({ kind: "tooLong" });
    expect(environmentIn(area({ argv: ["program"], env: [] }).subarray(0, 2), ["A"])).toEqual({
      kind: "malformed",
    });
  });
});
