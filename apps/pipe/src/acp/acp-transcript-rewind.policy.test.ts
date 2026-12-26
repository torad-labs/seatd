import { expect, test } from "bun:test";
import { currentTranscriptOf, rewindMarkOf } from "./acp-transcript-rewind.policy.ts";

/* What a transcript says once some of its last messages were taken back. */

const said = (uuid: string): string => JSON.stringify({ type: "user", uuid, message: { content: uuid } });
const TITLE = JSON.stringify({ type: "custom-title", customTitle: "Parser" });

test("a transcript is read without what its rewinds took back, and keeps the session's title", () => {
  const once = [said("u-1"), said("u-2"), TITLE, rewindMarkOf("s", "u-1"), said("u-3")];
  const twice = [...once, said("u-4"), rewindMarkOf("s", "u-3"), said("u-5")];
  const all = [...twice, rewindMarkOf("s", null), said("u-6")];
  const uuidsOf = (lines: readonly string[]): readonly string[] =>
    [...currentTranscriptOf(lines.join("\n")).matchAll(/"uuid":"(?<uuid>[^"]+)"/gu)].map(
      (match) => match.groups?.uuid ?? "",
    );

  expect(uuidsOf(once)).toEqual(["u-1", "u-3"]);
  expect(uuidsOf(twice)).toEqual(["u-1", "u-3", "u-5"]);
  expect(uuidsOf(all)).toEqual(["u-6"]);
  expect(currentTranscriptOf(all.join("\n"))).toContain(TITLE);
});
