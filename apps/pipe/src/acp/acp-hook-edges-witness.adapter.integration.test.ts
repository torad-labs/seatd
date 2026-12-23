import { afterAll, expect, test } from "bun:test";
import { foldersUnder } from "./_acp-carried-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgyConnection } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { hookEdgesOf } from "./acp-hook-edges.adapter.ts";

/*
 * The shells a connection's launch witness stands in front of are the ones the `agy` it watches finds. SessionStart's
 * hooks may export a different `PATH`, so the witness is made for the environment `agy` is started with, not the
 * translator's: a shell only that `PATH` holds is witnessed, one it lacks is not, and a witnessed shell runs the
 * program that `PATH` names. The `agy` here is a script that asks its own shell for `bash` as `agy` does.
 */

const roots: string[] = [];
const open: AgyConnection[] = [];
const openings: Promise<unknown>[] = [];

afterAll(async (): Promise<void> => {
  for (const connection of open) {
    connection.close();
  }
  await Promise.all(openings);
  for (const root of roots) {
    Bun.spawnSync(["rm", "-rf", root]);
  }
});

function run(...argv: readonly string[]): string {
  const done = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" });
  if (done.exitCode !== 0) {
    throw new Error(`${argv.join(" ")} failed: ${done.stderr.toString().trim()}`);
  }
  return done.stdout.toString().trim();
}

function folderIn(parent: string, name: string): string {
  const folder = `${parent}/${name}`;
  run("mkdir", "-p", folder);
  return folder;
}

async function executable(path: string, text: string): Promise<void> {
  await Bun.write(path, text);
  run("chmod", "755", path);
}

/** A program named `name` in `folder` that only says `label`. */
async function shellLabelled(folder: string, name: string, label: string): Promise<void> {
  await executable(`${folder}/${name}`, `#!/bin/sh\necho ${label}\n`);
}

/** An agent that records which `bash` its PATH finds and what that `bash` says when run, then waits for its input to end. */
async function agentIn(root: string): Promise<string> {
  const path = `${root}/agent`;
  await executable(
    path,
    [
      "#!/bin/sh",
      `command -v bash > '${root}/found' || true`,
      `bash -c : > '${root}/said' 2>/dev/null || true`,
      `: > '${root}/ready'`,
      "read -r line",
      "",
    ].join("\n"),
  );
  return path;
}

interface Scene {
  readonly root: string;
  /** Where the agent was started with `bash` on the PATH the translator has, and on the one SessionStart exports. */
  readonly translatorBin: string;
  readonly hookBin: string;
}

function sceneOf(): Scene {
  const root = run("mktemp", "-d", `${Bun.env.TMPDIR ?? "/tmp"}/seatd-witness-env-XXXXXX`);
  roots.push(root);
  return { root, translatorBin: folderIn(root, "translator-bin"), hookBin: folderIn(root, "hook-bin") };
}

/** Starts the agent as the hook edges do, with the translator's `PATH` and `hookPath` exported by SessionStart. */
async function startedWith(scene: Scene, hookPath: string | undefined): Promise<{ binDir: string }> {
  const { root } = scene;
  const runtime = folderIn(root, "runtime");
  const env = Object.fromEntries([
    ["HOME", root],
    ["XDG_RUNTIME_DIR", runtime],
    ["PATH", scene.translatorBin],
  ]);
  const edges = await hookEdgesOf({
    bridge: parseAcpBridgeConfig([`--agy-bin=${await agentIn(root)}`], root),
    cwd: root,
    env,
    configDir: undefined,
    transcriptPathOf: (): undefined => undefined,
    log: (): void => undefined,
    resolve: (path: string): Promise<string | undefined> => Promise.resolve(path),
    witnesses: createConnectionWitnesses({ env, isScheduleDenied: false, log: (): void => undefined }),
    agy: createTranslatorAgyState(root, "session"),
    mcpFolder: folderIn(root, "mcp"),
  });
  const hookEnv: Record<string, string> = {};
  if (hookPath !== undefined) {
    hookEnv.PATH = hookPath;
  }
  const { connection } = edges.startAgy(parseClaudeArgs([]), { hookEnv });
  if (connection === undefined) {
    throw new Error("the agent was not started");
  }
  open.push(connection);
  // It opens no conversation: the opening is over once the connection is closed.
  openings.push(connection.open({ conversation: undefined, model: undefined, effort: undefined }));
  await waitUntil(() => exists(`${root}/ready`), "the agent having asked for bash");
  const under = foldersUnder(runtime);
  const [witnessFolder] = [
    ...new Bun.Glob("seatd-pipe-launches-*").scanSync({ cwd: under, onlyFiles: false }),
  ].filter((name) => !name.endsWith(".lock"));
  return { binDir: `${under}/${witnessFolder ?? ""}/bin` };
}

function exists(path: string): boolean {
  return Bun.spawnSync(["test", "-e", path]).exitCode === 0;
}

async function readText(path: string): Promise<string> {
  return (await Bun.file(path).text()).trim();
}

test("with no PATH of its own from SessionStart, the shim runs the bash the translator's PATH finds", async () => {
  const scene = sceneOf();
  await shellLabelled(scene.translatorBin, "bash", "translator-bash");
  const { binDir } = await startedWith(scene, undefined);

  expect(await readText(`${scene.root}/found`)).toBe(`${binDir}/bash`);
  expect(await readText(`${scene.root}/said`)).toBe("translator-bash");
});

test("a PATH SessionStart exports that holds a different bash is the one the shim runs", async () => {
  const scene = sceneOf();
  await shellLabelled(scene.translatorBin, "bash", "translator-bash");
  await shellLabelled(scene.hookBin, "bash", "hook-bash");
  const { binDir } = await startedWith(scene, scene.hookBin);

  expect(await readText(`${scene.root}/found`)).toBe(`${binDir}/bash`);
  expect(await readText(`${scene.root}/said`)).toBe("hook-bash");
});

test("a PATH SessionStart exports that holds no bash leaves the agent none, not the translator's", async () => {
  const scene = sceneOf();
  await shellLabelled(scene.translatorBin, "bash", "translator-bash");
  const { binDir } = await startedWith(scene, scene.hookBin);

  expect(exists(`${binDir}/bash`)).toBe(false);
  expect(await readText(`${scene.root}/found`)).toBe("");
  expect(await readText(`${scene.root}/said`)).toBe("");
});

test("a bash only the PATH SessionStart exports holds is witnessed", async () => {
  const scene = sceneOf();
  await shellLabelled(scene.hookBin, "bash", "hook-bash");
  const { binDir } = await startedWith(scene, scene.hookBin);

  expect(await readText(`${scene.root}/found`)).toBe(`${binDir}/bash`);
  expect(await readText(`${scene.root}/said`)).toBe("hook-bash");
});
