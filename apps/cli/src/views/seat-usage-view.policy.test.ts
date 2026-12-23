import { expect, test } from "bun:test";
import type { SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { seatUsageBlock, seatUsageWire } from "./seat-usage-view.policy.ts";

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

test("seat usage formats bytes and CPU time without changing the figures or hiding live accounting", () => {
  const seats = [
    FIGURES,
    { ...FIGURES, seat: "empty", memoryBytes: 0, memoryMax: 512 },
    {
      ...FIGURES,
      seat: "builder",
      memoryBytes: 536_870_912,
      memoryHigh: 5_583_457_485,
      memoryMax: 8_589_934_592,
      cpuUsec: 7_500_000_000,
      cpuUserUsec: 7_410_000_000,
      cpuSystemUsec: 90_000_000,
    },
  ];
  const summed = { seats, accounting: "summed" } as const;
  const [header, files, empty, builder] = seatUsageBlock({ seats }, PLAIN).map(plainText);
  expect(header).toContain("CPU");
  expect(header).not.toContain("CPU (LIVE)");
  expect(files).toContain("96M");
  expect(files).toContain("4.5s user 4.1s · system 0.4s");
  expect(empty).toContain("0B · max 512B");
  expect(builder).toContain("512M of 5.2G high · max 8G");
  expect(builder).toContain("2h05m user 2h03m · system 1m30s");
  expect(plainText(seatUsageBlock(summed, PLAIN)[0] ?? [])).toContain("CPU (LIVE)");
  expect<unknown>(seatUsageWire(summed)).toStrictEqual(summed);
  expect<unknown>(seatUsageWire({ seats })).toStrictEqual({ seats });
});
