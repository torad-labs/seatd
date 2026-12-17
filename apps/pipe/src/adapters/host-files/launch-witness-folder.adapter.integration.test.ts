import { afterAll, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { announceLegacyLaunchSync } from "./launch-witness-folder.adapter.ts";

/*
 * What a translator of an older layout reads of a launch is published whole: written beside its place and renamed
 * there, so its shim never reads part of one, and nothing found at a name an earlier write would have used, a link
 * included, is written through.
 */

const PERMISSION_BITS = 0o1000;
const OWNER_ONLY = 0o600;
const CALL = { conversationId: "conv", callId: "call-1", names: ["call-1"], command: "make test" } as const;
const NAME = `${CALL.conversationId}.${CALL.callId}`;
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function witnessDir(layout: "id" | "doubt"): string {
  const dir = realpathSync(mkdtempSync("/tmp/seatd-witness-test-"));
  dirs.push(dir);
  mkdirSync(`${dir}/calls`);
  if (layout === "doubt") {
    mkdirSync(`${dir}/doubt`);
  }
  return dir;
}

test("a link at the name an earlier write of the same pid used is not written through", () => {
  const dir = witnessDir("id");
  const path = `${dir}/calls/${NAME}`;
  writeFileSync(`${dir}/decoy`, "untouched");
  symlinkSync(`${dir}/decoy`, `${path}.id.${process.pid}.new`);

  announceLegacyLaunchSync(dir, CALL);

  expect(readFileSync(`${dir}/decoy`, "utf8")).toBe("untouched");
  expect(lstatSync(`${path}.id`).isFile()).toBe(true);
  expect(readFileSync(`${path}.id`, "utf8")).toBe("call-1\n");
  expect(readFileSync(`${path}.cmd`, "utf8")).toBe(CALL.command);
  expect(lstatSync(`${path}.cmd`).mode % PERMISSION_BITS).toBe(OWNER_ONLY);
});

test("in the layout whose shims list calls/ by name, only the whole record is left there", () => {
  const dir = witnessDir("doubt");
  writeFileSync(`${dir}/decoy`, "untouched");
  symlinkSync(`${dir}/decoy`, `${dir}/calls/.${NAME}.${process.pid}.new`);

  announceLegacyLaunchSync(dir, CALL);

  expect(readFileSync(`${dir}/decoy`, "utf8")).toBe("untouched");
  expect(readFileSync(`${dir}/calls/${NAME}`, "utf8")).toBe(`call-1\n${CALL.command}`);
  expect(readdirSync(`${dir}/calls`).filter((name) => !name.startsWith("."))).toEqual([NAME]);
});
