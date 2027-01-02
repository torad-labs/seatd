import { afterAll, expect, test } from "bun:test";
import { foldersUnder } from "./_acp-carried-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgyConnection } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { hookEdgesOf } from "./acp-hook-edges.adapter.ts";
import { isMirroredWorkspace } from "./agy-mirror-workspace.adapter.ts";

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
      `pwd > '${root}/place'; echo "$*" > '${root}/given'`,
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
async function startedWith(
  scene: Scene,
  hookPath: string | undefined,
  options: { readonly isAside?: boolean } = {},
): Promise<{ readonly binDir: string; readonly connection: AgyConnection }> {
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
    agy: createTranslatorAgyState(root),
    mcpFolder: folderIn(root, "mcp"),
  });
  const hookEnv: Record<string, string> = {};
  if (hookPath !== undefined) {
    hookEnv.PATH = hookPath;
  }
  const { connection } = edges.startAgy({ hookEnv, ...options });
  if (connection === undefined) {
    throw new Error("the agent was not started");
  }
  open.push(connection);
  // It opens no conversation: the opening is over once the connection is closed.
  const settings = { cwd: root, folders: [`${root}/extra`] };
  openings.push(connection.open({ conversation: undefined, ...(options.isAside !== true && settings) }));
  await waitUntil(() => exists(`${root}/ready`), "the agent having asked for bash");
  const under = foldersUnder(runtime);
  const [witnessFolder] = [
    ...new Bun.Glob("seatd-pipe-launches-*").scanSync({ cwd: under, onlyFiles: false }),
  ].filter((name) => !name.endsWith(".lock"));
  return { binDir: `${under}/${witnessFolder ?? ""}/bin`, connection };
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

test("a bash on SessionStart's PATH is witnessed whether it overrides the translator's bash or supplies the only one", async () => {
  for (const hasTranslatorBash of [false, true]) {
    const scene = sceneOf();
    if (hasTranslatorBash) {
      await shellLabelled(scene.translatorBin, "bash", "translator-bash");
    }
    await shellLabelled(scene.hookBin, "bash", "hook-bash");
    const { binDir } = await startedWith(scene, scene.hookBin);
    const label = `translator bash: ${hasTranslatorBash}`;
    expect(await readText(`${scene.root}/found`), label).toBe(`${binDir}/bash`);
    expect(await readText(`${scene.root}/said`), label).toBe("hook-bash");
  }
});

test("a PATH SessionStart exports that holds no bash leaves the agent none, not the translator's", async () => {
  const scene = sceneOf();
  await shellLabelled(scene.translatorBin, "bash", "translator-bash");
  const { binDir } = await startedWith(scene, scene.hookBin);

  expect(exists(`${binDir}/bash`)).toBe(false);
  expect(await readText(`${scene.root}/found`)).toBe("");
  expect(await readText(`${scene.root}/said`)).toBe("");
});

test("an agy asked aside runs in a folder of its own that the mirror passes over, with none of the session's folders, and the folder goes with it", async () => {
  const scene = sceneOf();
  const { binDir, connection } = await startedWith(scene, undefined, { isAside: true });
  const place = await readText(`${scene.root}/place`);
  const given = await readText(`${scene.root}/given`);
  const isMirrored = await isMirroredWorkspace(place, (): void => undefined);
  const witness = binDir.slice(0, -"/bin".length);
  // Where it really is, as `pwd` says it: on macOS the temporary folder is behind a link.
  const real = run("realpath", witness);
  connection.close();

  expect(place).toBe(`${real}/aside`);
  expect(given).toContain(`--add-dir ${witness}`);
  expect(given).not.toContain(`${scene.root}/mcp`);
  expect(given).not.toContain(`${scene.root}/extra`);
  expect(isMirrored).toBe(false);
  expect(exists(place)).toBe(false);
});

test("the session's own agy runs in the session's folder, with its folders and its MCP servers'", async () => {
  const scene = sceneOf();
  await startedWith(scene, undefined);

  expect(await readText(`${scene.root}/place`)).toBe(run("realpath", scene.root));
  const given = await readText(`${scene.root}/given`);
  expect(given).toContain(`${scene.root}/mcp`);
  expect(given).toContain(`${scene.root}/extra`);
});
