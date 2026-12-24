import { expect, test } from "bun:test";
import type { VerbAccess } from "@seatd/protocol/verb-spec";
import { VERB_NAMES, verbSpecOf } from "@seatd/protocol/verbs";

/** A paragraph break, or the start of a list item: where SECURITY.md's statements part. */
const STATEMENT_BREAK = /\n\s*\n|\n(?=- )/u;
const WHITESPACE = /\s+/gu;
const QUOTED_NAME = /`(?<name>[^`]+)`/gu;

const SECURITY_PATH = Bun.fileURLToPath(new URL("../../../../SECURITY.md", import.meta.url));

/** SECURITY.md's paragraphs, each joined onto one line so a list that wraps reads as one. */
async function securityParagraphs(): Promise<readonly string[]> {
  const text = await Bun.file(SECURITY_PATH).text();
  return text.split(STATEMENT_BREAK).map((paragraph) => paragraph.replaceAll(WHITESPACE, " "));
}

/** The verbs a list SECURITY.md states names, by the words that open it, as a set of names. */
function namedAfter(paragraphs: readonly string[], opening: string): ReadonlySet<string> {
  const stated = paragraphs.flatMap((paragraph) => {
    const list = paragraph.split(`${opening} (`)[1]?.split(")")[0];
    if (list === undefined) {
      return [];
    }
    return [...list.matchAll(QUOTED_NAME)].map((quoted) => quoted.groups?.name ?? "");
  });
  return new Set(stated);
}

/** The core verbs whose row in the table gives the access `holds` asks about. */
function verbsWhere(holds: (access: VerbAccess) => boolean): ReadonlySet<string> {
  return new Set(VERB_NAMES.filter((verb) => holds(verbSpecOf(verb).access)));
}

test("the documented host-only and own-seat attach sets match the verb table", async () => {
  const policy = await securityParagraphs();
  expect(namedAfter(policy, "the host-only verbs")).toEqual(
    verbsWhere((access) => access.callers === "hostOnly"),
  );
  expect(namedAfter(policy, "the interactive attach verbs")).toEqual(
    verbsWhere((access) => access.attach === "ownSeat"),
  );
});
