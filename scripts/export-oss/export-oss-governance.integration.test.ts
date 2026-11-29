import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { committedFile, exportOf, type Outcome, privateMarkers } from "./_export-oss-rig.ts";

/**
 * A seat's role name cited with the number of a decision it recorded, as a comment cites a lead's ruling, is flagged as
 * internal governance, while a plain `-lead` seat name in a test passes. Checked over the rig's markers in every tree,
 * and over `.docs/oss-export-markers.txt` when this tree holds it.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** A seat's role and a decision's number, built from parts: `<name>-lead` and `Q<n>` or `D<n>`. */
const ROLE = ["gateway", "lead"].join("-");
const CITED = [`(${ROLE} Q5)`, `${ROLE}, D12`, `per ${ROLE} Q1`];
/** A plain `-lead` seat name in a test, with no decision cited, which is a free-form seat name and passes. */
const PLAIN_SEAT = `seat:${["research", "lead"].join("-")}`;

const SAMPLE: ReadonlyMap<string, string> = new Map([
  ["src/cited.ts", CITED.map((cite) => `// as ruled ${cite}\n`).join("")],
  ["src/seat.test.ts", `const REQUESTER = "${PLAIN_SEAT}";\n`],
]);

test("finds a seat's role cited with the number of its decision, and passes a plain seat name", async () => {
  const result: Outcome = await exportOf(SAMPLE);
  expect(result.hits).toEqual(["tool\tsrc/cited.ts"]);
});

if (privateMarkers !== undefined) {
  const markers: string = privateMarkers;
  test("the private markers file finds a seat's role cited with the number of its decision", async () => {
    const result: Outcome = await exportOf(SAMPLE, {
      args: ["--markers", ".docs/real.txt"],
      async prepare(tree: string): Promise<void> {
        await committedFile(tree, { path: "keep.txt", bytes: "kept\n" });
        await Bun.write(`${tree}/.docs/real.txt`, markers);
      },
    });
    expect(result.hits).toEqual(["tool\tsrc/cited.ts"]);
  });
}
