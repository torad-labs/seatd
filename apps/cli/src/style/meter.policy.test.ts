import { expect, test } from "bun:test";
import type { Look } from "./look.policy.ts";
import { meterPieces } from "./meter.policy.ts";
import { plainText } from "./paint.policy.ts";

const TRACK_CELLS = 20;
const LIMIT = 100;
const OVER_CAP = 150;
const HALF = 50;
const WARNING = 75;
const UNICODE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };

test("adding a soft cap marks but never shifts the track, and changes tone at the threshold", () => {
  const half = { used: HALF, look: UNICODE };
  expect(meterPieces(half)).toEqual([]);
  const limited = { ...half, hard: LIMIT };
  expect(plainText(meterPieces({ ...limited, look: { ...UNICODE, isAscii: true } }))).toBe(
    "##########..........|",
  );
  const meter = (used: number): ReturnType<typeof meterPieces> =>
    meterPieces({ ...limited, used, soft: WARNING });
  const marked = meter(HALF);
  expect(plainText(marked)).toBe("██████████░░░░░╎░░░░┃");
  expect(marked[0]).toMatchObject({ tone: "good" });
  expect(meter(WARNING)[0]).toMatchObject({ tone: "warn" });
  expect(meter(LIMIT)[0]).toMatchObject({ tone: "bad" });

  const softOnly = meterPieces({ used: OVER_CAP, soft: LIMIT, look: UNICODE });
  expect(plainText(softOnly)).toBe(`${"█".repeat(TRACK_CELLS)}╎`);
  expect(softOnly[0]).toMatchObject({ tone: "warn" });
  expect(plainText(meter(OVER_CAP))).toBe("███████████████╎████┃");
});
