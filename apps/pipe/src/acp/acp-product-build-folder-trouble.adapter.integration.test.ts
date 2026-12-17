import { expect, test } from "bun:test";
import { nameOf, startTokenOf } from "./_acp-product-build-folder.adapter.ts";
import {
  ADAPTER,
  type Claimer,
  claimedWith,
  claimer,
  endedWith,
  exists,
  inTrouble,
  madeFolder,
  run,
  stopped,
} from "./_acp-product-build-folder-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What the build folder does when it cannot do something: a trouble is said once for each kind on stderr and never fails
 * the claim, whichever way the helper or `ps` is lost; and a claimer killed at any moment leaves no folder that a later
 * build cannot tell is dead, while a live one's folder is never removed.
 */

const LIVE_COUNT = 4;
const KILLED_COUNT = 40;

/** The claimer loses its helper before it claims: it says it is ready, waits for a line, and then claims. */
function claimsAfterLosingItsHelper(root: string): string {
  return `
import { claimBuildFolder } from "${ADAPTER}";
console.log("ready");
await Bun.stdin.stream().getReader().read();
console.log(await claimBuildFolder(${JSON.stringify(root)}));
`;
}

/** A process that claims in `root` and waits to be killed. */
function claimsAndWaits(root: string): string {
  return `
import { claimBuildFolder } from "${ADAPTER}";
await claimBuildFolder(${JSON.stringify(root)});
await new Promise(() => {});
`;
}

/** The next `count` lines a reader says; what it reads past them is none, as the claimer says one line at a time. */
async function sayingLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  count: number,
): Promise<string[]> {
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

function byName(first: string, second: string): number {
  return first.localeCompare(second);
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

/** Whether `pid` is gone, or ended and only waiting to be reaped. */
function hasEnded(pid: number): boolean {
  const looked = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const state = looked.stdout.toString().trim();
  return state.length === 0 || state.startsWith("Z");
}

test("a helper that died before the claim is said once on stderr, and the claim still succeeds", async () => {
  const root = await madeFolder();
  try {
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
  } finally {
    await Bun.$`rm -rf ${root}`.quiet();
  }
});

/** The names of the build folders in `root`. */
function foldersIn(root: string): string[] {
  return [...new Bun.Glob("*").scanSync({ cwd: root, onlyFiles: false })].toSorted(byName);
}

test("claimers killed at any moment leave nothing the next build cannot tell is dead, and no live folder is removed", async () => {
  const root = await madeFolder();
  try {
    const live: Claimer[] = [];
    for (let at = 0; at < LIVE_COUNT; at += 1) {
      live.push(await claimer(root));
    }
    const liveNames = live.map((claimed) => claimed.folder.slice(root.length + 1)).toSorted(byName);
    const killed = Array.from({ length: KILLED_COUNT }, (_, at) => {
      const child = run(claimsAndWaits(root));
      return { child, after: at };
    });
    await Promise.all(
      killed.map(async ({ child, after }) => {
        await Bun.sleep(after);
        child.kill("SIGKILL");
        await child.exited;
      }),
    );
    const next = await claimer(root);
    expect(liveNames.every((name) => exists(`${root}/${name}`))).toBe(true);
    const nextName = next.folder.slice(root.length + 1);
    await waitUntil(
      () => foldersIn(root).join("\n") === [...liveNames, nextName].toSorted(byName).join("\n"),
      "the folders of the killed claimers to be gone, and only the live ones to remain",
    );
    expect(await Promise.all([...live, next].map(stopped))).toEqual(
      Array.from({ length: LIVE_COUNT + 1 }, () => 0),
    );
  } finally {
    await Bun.$`rm -rf ${root}`.quiet();
  }
});

test("a folder named for a process that ended is told apart from one named for a live process", async () => {
  const root = await madeFolder();
  try {
    const dead = Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore" });
    const gone = nameOf(dead.pid, startTokenOf(dead.pid));
    dead.kill("SIGKILL");
    await dead.exited;
    const here = nameOf(process.pid, startTokenOf(process.pid));
    await Bun.$`mkdir ${root}/${gone} ${root}/${here}`.quiet();
    const next = await claimer(root);
    expect([exists(`${root}/${gone}`), exists(`${root}/${here}`)]).toEqual([false, true]);
    const ended = await endedWith(root, next);
    expect(ended.said).toEqual([]);
  } finally {
    await Bun.$`rm -rf ${root}`.quiet();
  }
});
