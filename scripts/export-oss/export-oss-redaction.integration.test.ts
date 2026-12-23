import { expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd, setUp } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  CLEAN,
  committedFile,
  EXPORT,
  environmentIn,
  exists,
  exportOf,
  FAILED,
  FOUND,
  MARKERS,
  NEUTRAL,
  type Outcome,
  PERSON,
  privateMarkers,
  withRepository,
} from "./_export-oss-rig.ts";
import { markerHits } from "./export-findings.ts";
import { rulesOf } from "./export-rules.ts";

/**
 * What a second adversarial reading found the export's report and errors still said, or its sweep still missed:
 * a plain marker a decoded view stood in for, a path printed in part, a tool's own words, and an allowlist slow
 * enough to stall. Each runs the real export over a small git tree (_export-oss-rig.ts); PERSON is the marker.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** Where a planted name is cut across two names of a path, so neither holds it whole. */
const NAME_CUT = 4;
/** Enough allowed home paths to make a quadratic span check take seconds, and a linear one a fraction of one. */
const ALLOWED_REPEATS = 90_000;
const LINEAR_BUDGET_MS = 1500;
/** A redacted path prints as its class and a short hash of the path, never a part of it. */
const REDACTED = /^<redacted:[a-z-]+:[0-9a-f]{12}>$/u;
/**
 * An allow line for the laptop host marker, which the markers must not hold. The marker is built from its parts, so
 * this file, which the export publishes, does not spell it.
 */
const LAPTOP_ALLOWANCE = new RegExp(String.raw`^allow\s.*${["mac", "book"].join("")}`, "iu");

test("finds a plain marker in a JSON array of strings the base64 alphabet spells", async () => {
  // Nine letters is not whole base64, so a marker of that length is padded to one that is.
  const marker = `${PERSON}abc`;
  const result: Outcome = await exportOf(new Map([["notes/list.json", JSON.stringify([marker])]]), {
    args: ["--markers", ".docs/padded.txt"],
    async prepare(tree: string): Promise<void> {
      await Bun.write(`${tree}/.docs/padded.txt`, `exclude private-records/\nperson ${marker}\n`);
    },
  });
  expect(result.hits).toEqual(["person\tnotes/list.json"]);
});

test("prints a path holding a marker anywhere in it as its class and a hash, never a part of it", async () => {
  const result: Outcome = await exportOf(new Map(), {
    async prepare(tree: string): Promise<void> {
      await committedFile(tree, {
        path: `box/${PERSON.slice(0, NAME_CUT)}\n${PERSON.slice(NAME_CUT)}.txt`,
        bytes: "plain\n",
      });
      await committedFile(tree, { path: `a/${PERSON}/b.txt`, bytes: `/home/${PERSON}\n` });
    },
  });
  expect(result.exit).toBe(FOUND);
  const paths = result.hits.map((hit) => hit.split("\t")[1] ?? "");
  expect(
    paths.every((path) => REDACTED.test(path)),
    paths.join(" "),
  ).toBe(true);
  expect(result.printed).not.toContain(PERSON.slice(0, NAME_CUT));
  expect(result.printed).not.toContain(PERSON.slice(NAME_CUT));
});

test("prints no tool's own error, and never the folder or TMPDIR, when a step fails", async () => {
  await withRepository(NEUTRAL, async (tree) => {
    await Bun.write(`${tree}/${PERSON}`, "a file where a folder is asked for\n");
    const runs = [
      { args: [`${tree}/${PERSON}/child`], env: environmentIn(tree) },
      {
        args: [`${tree}/out`],
        env: Object.fromEntries([
          ...Object.entries(environmentIn(tree)),
          ["TMPDIR", `${tree}/${PERSON}-tmp/none`],
        ]),
      },
      {
        args: [`${tree}/out`],
        env: Object.fromEntries([
          ...Object.entries(environmentIn(tree)),
          ["GIT_DIR", `${tree}/${PERSON}-git`],
        ]),
      },
    ];
    for (const { args, env } of runs) {
      const run = await runToEnd(["bash", EXPORT, ...args], { cwd: tree, env });
      expect(await exists(`${tree}/out`)).toBe(false);
      expect({ exit: run.exit, isPrinted: `${run.stdout}${run.stderr}`.includes(PERSON) }).toEqual({
        exit: FAILED,
        isPrinted: false,
      });
    }
    const recovered = await runToEnd(["bash", EXPORT, `${tree}/${PERSON}-out`], {
      cwd: tree,
      env: environmentIn(tree),
    });
    expect(recovered.exit, recovered.stderr).toBe(CLEAN);
    expect(`${recovered.stdout}${recovered.stderr}`).not.toContain(PERSON);
  });
});

test("never prints gitleaks' own words, which can repeat what it read", async () => {
  const result: Outcome = await exportOf(new Map(), {
    async prepare(tree: string): Promise<void> {
      const said = `#!/bin/sh\nprintf '%s\\n' 'cannot read ${PERSON}' >&2\nexit 7\n`;
      await Bun.write(`${tree}/.failing/gitleaks`, said);
      await setUp(["chmod", "+x", `${tree}/.failing/gitleaks`], { cwd: tree });
    },
    pathFirst: ".failing",
  });
  expect({ exit: result.exit, isPrinted: result.printed.includes(PERSON) }).toEqual({
    exit: FAILED,
    isPrinted: false,
  });
  expect(result.printed).toContain("gitleaks failed (exit 7)");
});

test("checks a megabyte of allowed home paths on one line, its sweep in a second and a half", async () => {
  // One line, so every allowed span is in the one text the shapes are looked for in.
  const allowed = "/home/tester/x ".repeat(ALLOWED_REPEATS);
  const result: Outcome = await exportOf(new Map([["src/many.txt", allowed]]));
  expect(result.hits).toEqual([]);
  // The sweep alone is timed: the whole export also makes a repository and starts git and gitleaks, whose time
  // says nothing of whether the span check is linear and grows with how loaded the machine is.
  const path = "src/many.txt";
  const name = new TextEncoder().encode(path);
  const copied = [
    { entry: { mode: "100644", object: "", name, path }, bytes: new TextEncoder().encode(allowed) },
  ];
  const rules = rulesOf(MARKERS);
  const started = performance.now();
  expect(markerHits(copied, rules)).toEqual([]);
  expect(performance.now() - started).toBeLessThan(LINEAR_BUDGET_MS);
});

if (privateMarkers !== undefined) {
  const markers: string = privateMarkers;
  test("the markers pass no laptop's name, as hardware or as a machine's", () => {
    expect(markers.split("\n").filter((line) => LAPTOP_ALLOWANCE.test(line))).toEqual([]);
  });
}
