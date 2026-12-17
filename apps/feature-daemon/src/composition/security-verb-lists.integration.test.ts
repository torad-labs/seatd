import { describe, expect, test } from "bun:test";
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

describe("the verb lists SECURITY.md states are the verb table's access", () => {
  test("the verbs it names host-only are the verbs the table opens to the host alone", async () => {
    const stated = namedAfter(await securityParagraphs(), "the host-only verbs");
    expect(stated).toEqual(verbsWhere((access) => access.callers === "hostOnly"));
  });

  test("the verbs it names an attach token's are the verbs the table opens to an attach token on its own seat", async () => {
    const stated = namedAfter(await securityParagraphs(), "the interactive attach verbs");
    expect(stated).toEqual(verbsWhere((access) => access.attach === "ownSeat"));
  });
});
