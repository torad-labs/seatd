import { expect, test } from "bun:test";
import { parseSizeBytes } from "./memory-size.policy.ts";

const FLAG = "--memory-below";
const KIB = 1024;
const MIB = 1_048_576;
const GIB = 1_073_741_824;
const TIB = 1_099_511_627_776;
const HALF_A_GIB = 536_870_912;
/** 14 GiB. */
const FOURTEEN_GIB = 15_032_385_536;

test("--memory-below distinguishes binary sizes from malformed and unrepresentable values", () => {
  for (const [raw, bytes] of [
    ["1", 1],
    ["1024", KIB],
    ["1K", KIB],
    ["1M", MIB],
    ["512M", HALF_A_GIB],
    ["14G", FOURTEEN_GIB],
    ["1.5G", GIB + HALF_A_GIB],
    ["1T", TIB],
  ] as const) {
    expect(parseSizeBytes(raw, FLAG), raw).toEqual({ ok: true, value: bytes });
  }
  for (const raw of ["", "G", "14g", "14GB", "14GiB", "-1G", "1,5G", "20%", " 14G", "1e9", ".5G"]) {
    expect(parseSizeBytes(raw, FLAG), JSON.stringify(raw)).toEqual({
      ok: false,
      error: "--memory-below must be a size such as 14G, 1.5G or 512M, in units of 1024",
    });
  }
  for (const raw of ["0", "0G", "0.5", "99999999T"]) {
    expect(parseSizeBytes(raw, FLAG), raw).toEqual({
      ok: false,
      error: `--memory-below is not a size this machine could have: ${raw}`,
    });
  }
});
