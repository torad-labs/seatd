import { afterAll, expect, test } from "bun:test";
import type { ByteReader } from "../pipe/pipe-stream.types.ts";
import { nameOf } from "./_acp-product-build-folder.adapter.ts";
import {
  ADAPTER,
  claimedWith,
  hasEnded,
  inTrouble,
  madeFolder,
  removeMadeFolders,
  run,
} from "./_acp-product-build-folder-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What the build folder does when it cannot do something: a trouble is said once for each kind on stderr and never fails
 * the claim, whichever way the helper or `ps` is lost.
 */
afterAll(removeMadeFolders);

/** The claimer loses its helper before it claims: it says it is ready, waits for a line, and then claims. */
function claimsAfterLosingItsHelper(root: string): string {
  return `
import { claimBuildFolder } from "${ADAPTER}";
console.log("ready");
await Bun.stdin.stream().getReader().read();
console.log(await claimBuildFolder(${JSON.stringify(root)}));
`;
}

/** The next `count` lines a reader says; what it reads past them is none, as the claimer says one line at a time. */
async function sayingLines(reader: ByteReader, count: number): Promise<string[]> {
  const decoder = new TextDecoder();
  let said = "";
  while (said.split("\n").length <= count) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    said += decoder.decode(chunk.value, { stream: true });
  }
  return said.split("\n").slice(0, count);
}

test("a helper that cannot start is said once on stderr, and the claim still succeeds", async () => {
  await inTrouble(["ps", "rm"], async (root, path) => {
    const claimed = await claimedWith(root, path);
    expect([claimed.isInRoot, claimed.code]).toEqual([true, 0]);
    expect(claimed.said).toHaveLength(1);
    expect(claimed.said[0]).toContain("did not start");
  });
});

test("a start that cannot be read is said once on stderr, and the claim still succeeds", async () => {
  await inTrouble(["sh", "cat", "rm"], async (root, path) => {
    await Bun.$`mkdir ${root}/${nameOf(process.pid, "first")} ${root}/${nameOf(process.pid, "second")}`.quiet();
    const claimed = await claimedWith(root, path);
    expect([claimed.isInRoot, claimed.code]).toEqual([true, 0]);
    expect(claimed.said).toHaveLength(1);
    expect(claimed.said[0]).toContain("start of process");
  });
});

test("a trouble of one kind said does not hide one of another kind", async () => {
  await inTrouble(["rm"], async (root, path) => {
    const claimed = await claimedWith(root, path);
    expect([claimed.isInRoot, claimed.code]).toEqual([true, 0]);
    expect(claimed.said).toHaveLength(2);
    expect(claimed.said.filter((line) => line.includes("did not start"))).toHaveLength(1);
    expect(claimed.said.filter((line) => line.includes("start of process"))).toHaveLength(1);
  });
});

test("a helper that died before the claim is said once on stderr, and the claim still succeeds", async () => {
  const root = await madeFolder();
  const child = run(claimsAfterLosingItsHelper(root));
  const lines = child.stdout.getReader();
  expect(await sayingLines(lines, 1)).toEqual(["ready"]);
  const helpers = (await Bun.$`pgrep -P ${child.pid}`.quiet().text())
    .split("\n")
    .filter((line) => line.length > 0);
  expect(helpers).toHaveLength(1);
  await Bun.$`kill -KILL ${helpers[0]}`.quiet();
  await waitUntil(() => hasEnded(Number(helpers[0])), "the helper to have ended");
  child.stdin.write("go\n");
  child.stdin.end();
  const [[folder], text, code] = await Promise.all([
    sayingLines(lines, 1),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const said = text.split("\n").filter((line) => line.length > 0);
  expect([folder?.startsWith(`${root}/`), code]).toEqual([true, 0]);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("could not be told where it is");
});
