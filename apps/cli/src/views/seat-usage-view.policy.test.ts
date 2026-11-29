import { expect, test } from "bun:test";
import type { SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import { seatUsageBlock, seatUsageWire } from "./seat-usage-view.policy.ts";

/** `seat usage`'s table: its CPU column says when the host sums CPU time over the processes alive now. */

const PLAIN: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const FIGURES: SeatUsageResult["seats"][number] = {
  seat: "files",
  scope: "seatd-spawn-files-0001.scope",
  memoryBytes: 100_663_296,
  cpuUsec: 4_500_000,
  cpuUserUsec: 4_100_000,
  cpuSystemUsec: 400_000,
  tasks: 3,
  memoryHigh: null,
  memoryMax: null,
};

function headOf(block: Block): string {
  return plainText(block[0] ?? []);
}

test("a host that sums a seat's use labels the CPU column live, and one that keeps the account does not", () => {
  const summed = headOf(seatUsageBlock({ seats: [FIGURES], accounting: "summed" }, PLAIN));
  const accounted = headOf(seatUsageBlock({ seats: [FIGURES] }, PLAIN));
  expect([
    summed.includes("CPU (LIVE)"),
    accounted.includes("CPU (LIVE)"),
    accounted.includes("CPU"),
  ]).toEqual([true, false, true]);
});

test("--json prints the reply as the daemon gave it: accounting summed where it says so, and no key where it does not", () => {
  expect([
    seatUsageWire({ seats: [FIGURES], accounting: "summed" }),
    seatUsageWire({ seats: [FIGURES] }),
  ]).toEqual([{ seats: [{ ...FIGURES }], accounting: "summed" }, { seats: [{ ...FIGURES }] }]);
});
