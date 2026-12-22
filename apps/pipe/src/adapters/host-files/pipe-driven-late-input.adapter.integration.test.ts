import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { untilSeenToEnd } from "../../pipe/_pipe-launcher-scene.adapter.ts";
import { answering, CATALOG, inFolder } from "./_driven-scene.ts";
import { ENTRY, env, framesOf, launchProgram, until } from "./_managed-launch.ts";

/* Input that comes once the program has ended. It ran to its own end, so nothing went wrong and nothing is missing. */

const EXIT = 5;
const MORE_THAN_A_PIPE = 1_000_000;

/** Says a last line and ends. */
function lastWords(root: string): string[] {
  return ["/bin/sh", "-c", `echo $$ > "${root}/pid"; echo done; exit ${EXIT}`];
}

/** Answers that last line with more input once a file is there. */
function replying(root: string): Promise<string> {
  const answers = [[], ["too late\n"], []].map((input, index) => ({
    sequence: index + 1,
    facts: [],
    input,
    outcome: "accepted",
  }));
  const isLate = `await Bun.file(${JSON.stringify(`${root}/late`)}).exists()`;
  return answering(`${root}/answers`, [CATALOG, ...answers], `while (!(${isLate})) await Bun.sleep(10);`);
}

async function ended(root: string): Promise<void> {
  const file = `${root}/pid`;
  await until(file, () => {
    if (existsSync(file) && readFileSync(file, "utf8").endsWith("\n")) {
      return true;
    }
  });
  await untilSeenToEnd(Number(await Bun.file(file).text()));
}

/** What the record says is missing from it, and how it ends. */
function recordIn(root: string): { readonly gaps: readonly unknown[]; readonly end: unknown } {
  const frames = framesOf(`${root}/run`);
  return { gaps: frames.filter((frame) => frame.kind === "gap"), end: frames.at(-1) };
}
const WHOLE: ReturnType<typeof recordIn> = { gaps: [], end: { kind: "closed", code: EXIT, isSealed: true } };

test("a workflow's program that has ended keeps its exit code, though its adapter still answers it", async () => {
  await inFolder(async (root) => {
    const launcher = launchProgram(root, await replying(root), lastWords(root));
    await ended(root);
    await Bun.write(`${root}/late`, "");
    const said = await new Response(launcher.stderr).text();
    expect({ code: await launcher.exited, said }).toEqual({ code: EXIT, said: "" });
    expect(recordIn(root)).toMatchObject(WHOLE);
  });
});

test("what a client types and an adapter answers once the program has ended leaves its record whole", async () => {
  await inFolder(async (root) => {
    const adapter = await replying(root);
    const args = ["--stream-v2", `${root}/run`, "--adapter", adapter, "--translator", "passthrough", "--"];
    const launcher = Bun.spawn([process.execPath, ENTRY, ...args, ...lastWords(root)], {
      env,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    await ended(root);
    // More than the pipe holds, so the launcher has read of it by the time it is all written.
    await launcher.stdin.write("x".repeat(MORE_THAN_A_PIPE));
    await launcher.stdin.flush();
    await Bun.write(`${root}/late`, "");
    expect(await launcher.exited).toBe(EXIT);
    expect(recordIn(root)).toMatchObject(WHOLE);
  });
});
