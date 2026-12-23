import { expect, test } from "bun:test";
import { refusal } from "./_verb-argument-rows.ts";
import { VERB_TABLE } from "./verbs.ts";

/*
 * Behind `work-label`, `declare` and `start` carry a work label to store, or the asking to take it off, and `spawn`
 * carries one for its seat. The wire reads only whether each was sent and is of its type; whether a label is one is
 * the daemon's to judge.
 */

const launch = { seat: "builder-a", provider: "claude", workDir: "/srv/work" };

test("every launch carries work literally and rejects a non-string instead of dropping it", () => {
  const work = "Not A Label";
  for (const verb of ["declare", "start", "spawn"] as const) {
    const read = VERB_TABLE[verb].parseArguments;
    expect(read({ ...launch, work }), verb).toMatchObject({ ok: true, value: { work } });
    expect<unknown>(read({ ...launch, work: false }), verb).toEqual(refusal("work must be a string"));
  }
});

test("keeping, clearing and replacing stored work are mutually exclusive", () => {
  for (const verb of ["declare", "start"] as const) {
    const read = VERB_TABLE[verb].parseArguments;
    expect(read(launch), verb).toMatchObject({ ok: true, value: { work: undefined, clearWork: undefined } });
    expect(read({ ...launch, clearWork: true }), verb).toMatchObject({
      ok: true,
      value: { work: undefined, clearWork: true },
    });
    expect<unknown>(read({ ...launch, clearWork: "yes" }), verb).toEqual(
      refusal("clearWork must be a boolean"),
    );
    expect<unknown>(read({ ...launch, work: "rel-2", clearWork: true }), verb).toEqual(
      refusal("work and clearWork are not sent together"),
    );
  }
});
