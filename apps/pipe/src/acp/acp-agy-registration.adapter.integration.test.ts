import { afterAll, expect, test } from "bun:test";
import { ownedAgyMcpFoldersIn } from "../adapters/host-files/agy-mcp-folder-files.adapter.ts";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { endOwned, own, ownFolder, owning } from "./_acp-owned-processes.ts";
import { type AgyRegistration, createAgyRegistration } from "./acp-agy-registration.adapter.ts";

/*
 * The MCP folder of a session holds the bearer of its loopback bridge. It goes with its translator however that ends,
 * and one a killed translator left is removed as the next session starts. A folder is removed only on proof that the
 * process that made it is dead: a live session's, one that names nobody, and what a link leads to are left alone.
 */

afterAll(endOwned);

const REGISTRATION = `${import.meta.dir}/acp-agy-registration.adapter.ts`;
const DEAD_FOLDERS = 3;
const SIGNALS = `${import.meta.dir}/acp-shutdown-signals.adapter.ts`;

function runtimeFolder(): string {
  const root = `/tmp/seatd-agy-registration-${crypto.randomUUID()}`;
  ownFolder(root);
  return root;
}

function startSession(root: string): AgyRegistration {
  const session = createAgyRegistration({
    env: Object.fromEntries([["XDG_RUNTIME_DIR", root]]),
    log: (line: string): never => {
      throw new Error(line);
    },
  });
  own(() => session.close());
  return session;
}

/** Another translator's process with its folder in `root`; `then` is what it does once the folder is there. */
async function translatorIn(root: string, then: string): Promise<{ dir: string; end(): Promise<unknown> }> {
  const script = `
    import { createAgyRegistration } from ${JSON.stringify(REGISTRATION)};
    import { acpShutdownSignals } from ${JSON.stringify(SIGNALS)};
    const signals = acpShutdownSignals(undefined);
    const registration = createAgyRegistration({ env: { XDG_RUNTIME_DIR: ${JSON.stringify(root)} }, log: console.error });
    signals.cleanup.add(() => registration.close());
    console.log(registration.dir);
    await Bun.stdin.text();
    ${then}
  `;
  const child = owning(
    Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "ignore" }),
  );
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  return {
    dir: new TextDecoder().decode(value).trim(),
    end: async (): Promise<unknown> => {
      child.stdin.end();
      return await child.exited;
    },
  };
}

test("a session removes the folder a killed translator left, and none that a live one uses", async () => {
  const root = runtimeFolder();
  const live = await translatorIn(root, "");
  const killed = await translatorIn(root, "process.kill(process.pid, 'SIGKILL')");
  await killed.end();
  expect(peerPathExists(killed.dir)).toBe(true);
  const session = startSession(root);
  expect(peerPathExists(killed.dir)).toBe(false);
  expect(peerPathExists(`${live.dir}/.agents/mcp_config.json`)).toBe(true);
  startSession(root);
  expect(peerPathExists(session.dir)).toBe(true);
  await live.end();
});

test("a dead translator's folder that cannot be removed keeps no other one", async () => {
  const root = runtimeFolder();
  // All of them run before any ends, since each one that starts removes the folders of those already dead.
  const translators = await Promise.all(
    Array.from({ length: DEAD_FOLDERS }, () => translatorIn(root, "process.kill(process.pid, 'SIGKILL')")),
  );
  await Promise.all(translators.map(({ end }) => end()));
  // The first the sweep comes to, so that it still has the others to remove.
  const [stuck = "", ...others] = ownedAgyMcpFoldersIn(root, "seatd-pipe-mcp-").map(({ dir }) => dir);
  expect(others).toHaveLength(DEAD_FOLDERS - 1);
  await Bun.$`mkdir ${stuck}/kept && touch ${stuck}/kept/file && chmod 500 ${stuck}/kept`.quiet();
  const session = createAgyRegistration({
    env: Object.fromEntries([["XDG_RUNTIME_DIR", root]]),
    log: (): void => undefined,
  });
  own(() => session.close());
  const left = others.filter(peerPathExists);
  expect(peerPathExists(stuck)).toBe(true);
  // So that the test's own folder can be removed.
  await Bun.$`chmod -R u+w ${root}`.quiet();
  expect(left).toEqual([]);
});

test("a translator that crashes takes its folder with it", async () => {
  const root = runtimeFolder();
  const crashed = await translatorIn(root, "setTimeout(() => { throw new Error('crash'); }, 0)");
  expect(peerPathExists(crashed.dir)).toBe(true);
  expect(await crashed.end()).not.toBe(0);
  expect(peerPathExists(crashed.dir)).toBe(false);
});

test("a dead translator's record gives no leave to remove what a link leads to, what others may enter, or a folder of another pid space", async () => {
  const root = runtimeFolder();
  const killed = await translatorIn(root, "process.kill(process.pid, 'SIGKILL')");
  const owner = await Bun.file(`${killed.dir}/owner.json`).text();
  await killed.end();
  const elsewhere = `${root}/elsewhere`;
  const folderWith = async (dir: string, ownerJson: string | undefined): Promise<string> => {
    await Bun.$`mkdir ${dir} && chmod 700 ${dir}`.quiet();
    if (ownerJson !== undefined) {
      await Bun.write(`${dir}/owner.json`, ownerJson);
      await Bun.$`chmod 600 ${dir}/owner.json`.quiet();
    }
    return dir;
  };
  const kept = [
    await folderWith(elsewhere, owner),
    await folderWith(`${root}/seatd-pipe-mcp-unnamed`, undefined),
    await folderWith(
      `${root}/seatd-pipe-mcp-foreign`,
      JSON.stringify({ ...JSON.parse(owner), pidDomain: "other" }),
    ),
    await folderWith(`${root}/seatd-pipe-mcp-shared`, owner),
  ];
  const linked = await folderWith(`${root}/seatd-pipe-mcp-holds-link`, owner);
  await Bun.$`chmod 755 ${root}/seatd-pipe-mcp-shared && ln -s ${elsewhere} ${root}/seatd-pipe-mcp-link && ln -s ${elsewhere} ${linked}/link`.quiet();
  startSession(root);
  expect(peerPathExists(linked)).toBe(false);
  expect(peerPathExists(`${elsewhere}/owner.json`)).toBe(true);
  expect(kept.filter((dir) => !peerPathExists(dir))).toEqual([]);
});
