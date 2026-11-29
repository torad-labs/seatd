import { describe, expect, test } from "bun:test";
import { keyBytes, keystrokesFor } from "./key-names.policy.ts";

describe("key names", () => {
  test("a printable character is itself", () => {
    expect(keyBytes("y")).toBe("y");
    expect(keyBytes("1")).toBe("1");
    expect(keyBytes("é")).toBe("é");
  });

  test("named keys are the bytes a terminal keyboard sends, whatever the case", () => {
    expect(keyBytes("Enter")).toBe("\r");
    expect(keyBytes("escape")).toBe("\u001b");
    expect(keyBytes("Tab")).toBe("\t");
    expect(keyBytes("Up")).toBe("\u001b[A");
    expect(keyBytes("BSpace")).toBe("\u007f");
    expect(keyBytes("PageDown")).toBe("\u001b[6~");
  });

  test("C-x is the control character and M-x is Escape then x", () => {
    expect(keyBytes("C-c")).toBe("\u0003");
    expect(keyBytes("c-C")).toBe("\u0003");
    expect(keyBytes("C-[")).toBe("\u001b");
    expect(keyBytes("M-b")).toBe("\u001bb");
  });

  test("a chord takes an ASCII character only, so one that upper-cases to ASCII is not the letter it turns into", () => {
    // `ß` upper-cases to `SS` and `ı` to `I`: read as Ctrl-S (XOFF) and Ctrl-I (Tab) they would freeze or tab the seat.
    for (const name of ["C-ß", "C-ı", "C-ſ", "C-é", "C-π", "M-é", "M-ß", "M-😀", "c-ß"]) {
      expect(keyBytes(name)).toBeUndefined();
      expect(keystrokesFor(name)).toBeUndefined();
    }
    expect(keyBytes("C-s")).toBe("\u0013");
    expect(keyBytes("C-I")).toBe("\t");
    expect(keyBytes("M-S")).toBe("\u001bS");
    expect(keyBytes("C-?")).toBe("\u007f");
    expect(keyBytes("M- ")).toBe("\u001b ");
  });

  test("anything else is not a key", () => {
    for (const name of ["", "Hyper", "yes", "C-", "C-1", "F13"]) {
      expect(keyBytes(name)).toBeUndefined();
    }
  });

  test("sendKey types the key and then Enter, but Enter alone is not doubled", () => {
    expect(keystrokesFor("y")).toBe("y\r");
    expect(keystrokesFor("Escape")).toBe("\u001b\r");
    expect(keystrokesFor("Enter")).toBe("\r");
    expect(keystrokesFor("Hyper")).toBeUndefined();
  });
});
