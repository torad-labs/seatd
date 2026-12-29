import type { ConfinedProcess, ConfinementBackend } from "./confinement.port.ts";
import { run, testFolder } from "./posix/_socket-files.ts";

/* What the suite of both confinement adapters (confinement.contract.ts) launches, and the folders it launches in. */

const TIMEOUT_MS = 10_000;
/** What the confined child runs: it tries both secrets, writes in its workspace, and answers one broker message. */
const PROBE = [
  "import { readFileSync, readSync, writeFileSync, writeSync } from 'node:fs';",
  "const fd = Number(process.env.SEATD_BROKER_FD);",
  "const results = {};",
  "for (const [label, target] of [['first', process.argv[2]], ['second', process.argv[3]]]) {",
  "  try { readFileSync(target, 'utf8'); results[label] = 'LEAKED'; } catch (e) { results[label] = e.code || 'BLOCKED'; }",
  "}",
  "writeFileSync(process.cwd() + '/built.txt', 'ok');",
  "writeSync(fd, JSON.stringify({ probe: results, fd }) + '\\n');",
  "const buf = Buffer.alloc(1024);",
  "const n = readSync(fd, buf, 0, buf.length, null);",
  "process.stdout.write(buf.subarray(0, n).toString('utf8'));",
].join("\n");

/** What the probe says of itself on the broker: what each secret's read came to, and the descriptor it spoke on. */
interface ProbeReport {
  readonly probe: { readonly first: string; readonly second: string };
  readonly fd: number;
}

/** The folders of one test. */
interface ConfinementFolders {
  readonly workspace: string;
  readonly deniedPath: string;
  readonly homeDir: string;
  /** A folder no sandbox names, for a program of the test's own. */
  readonly programs: string;
  remove(): Promise<void>;
}

async function confinementFolders(): Promise<ConfinementFolders> {
  const folder = testFolder("k3");
  const workspace = await folder.path("workspace");
  const deniedPath = await folder.path("denied");
  const homeDir = await folder.path("home");
  await run(["mkdir", workspace, deniedPath, homeDir]);
  return { workspace, deniedPath, homeDir, programs: await folder.path("programs"), remove: folder.remove };
}

/** Launches the probe confined, with one secret in the denied folder and one in the home. */
async function launchProbe(
  backend: ConfinementBackend,
  { workspace, deniedPath, homeDir }: ConfinementFolders,
): Promise<ConfinedProcess> {
  const secrets = [`${deniedPath}/host.token`, `${homeDir}/.ssh/id_ed25519`];
  await Promise.all(secrets.map((path) => Bun.write(path, crypto.randomUUID())));
  const script = `${workspace}/probe.ts`;
  await Bun.write(script, PROBE);
  return await backend.spawn({
    argv: [process.execPath, script, ...secrets],
    workspace,
    deniedPaths: [deniedPath],
    homeDir,
    shouldAttachBroker: true,
    timeoutMs: TIMEOUT_MS,
  });
}

/** The probe's first message on the broker. */
async function probeReport({ broker }: ConfinedProcess): Promise<ProbeReport> {
  const message = await broker?.read();
  return JSON.parse(new TextDecoder().decode(message ?? new Uint8Array()).trim());
}

export { confinementFolders, launchProbe, probeReport };
