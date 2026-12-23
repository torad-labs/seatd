import { expect, test } from "bun:test";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { outputLogBlock } from "./terminal-tools-view.policy.ts";

const ASCII: Look = { isColor: false, isAscii: true, width: undefined, isLive: false };

test("the ASCII logging receipt includes the path only while recording", () => {
  const lines = (outputLog: string | undefined): string[] =>
    outputLogBlock({ seat: "a", outputLog }, ASCII).map((line) => plainText(line).trimEnd());
  expect(lines("/l")).toEqual(["+ logging the output of a", "  path  /l"]);
  expect(lines(undefined)).toEqual(["+ stopped logging the output of a"]);
});
