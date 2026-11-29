import type { Environment } from "./cli-environment.types.ts";
import type { RemoteProgram } from "./remote-ssh.policy.ts";

const RUNTIME: string = Bun.argv[0] ?? "bun";

/** Isolated transport stand-in: executes SSH's one command through a real POSIX shell in a remote environment. */
const SSH = `
const args = Bun.argv.slice(2);
const command = args.at(-1);
const env = Object.fromEntries([
  ["PATH", process.env.SSH_FIXTURE_REMOTE_PATH], ["HOME", process.env.SSH_FIXTURE_REMOTE_HOME],
  ["SSH_FIXTURE_SSH_ARGS", JSON.stringify(args)],
  ["SSH_FIXTURE_HAD_LOCAL_TOKEN", String(process.env.SEATD_SEAT_TOKEN !== undefined)],
  ["SSH_FIXTURE_HAD_SEAT_PATH", String(process.env.SEATD_SEAT_PATH !== undefined)],
  ["SSH_FIXTURE_INTERACTIVE", process.env.SSH_FIXTURE_INTERACTIVE ?? "0"],
  ["SSH_FIXTURE_EXIT", process.env.SSH_FIXTURE_EXIT ?? "0"],
]);
const child = Bun.spawn(["/bin/sh", "-c", command], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`;

const REMOTE_CLI = `
const result = {
  program: Bun.argv[1].split("/").at(-1), argv: Bun.argv.slice(2), path: process.env.PATH,
  isTty: process.stdin.isTTY === true, hasLocalToken: process.env.SEATD_SEAT_TOKEN !== undefined,
  hasSeatPathOverride: process.env.SEATD_SEAT_PATH !== undefined,
  ssh: JSON.parse(process.env.SSH_FIXTURE_SSH_ARGS),
  sshHasLocalToken: process.env.SSH_FIXTURE_HAD_LOCAL_TOKEN === "true",
  sshHasSeatPath: process.env.SSH_FIXTURE_HAD_SEAT_PATH === "true",
};
if (process.env.SSH_FIXTURE_INTERACTIVE === "1") {
  process.stdin.once("data", (chunk) => {
    console.log(JSON.stringify({ ...result, input: chunk.toString() })); process.exit(0);
  });
  console.log("REMOTE_READY");
} else {
  let input = "";
  for await (const chunk of process.stdin) input += chunk.toString();
  console.log(JSON.stringify({ ...result, input }));
  if (process.env.SSH_FIXTURE_EXIT !== "0") console.error("native SSH stderr preserved");
  process.exit(Number(process.env.SSH_FIXTURE_EXIT));
}
`;

const ENTRY_PATHS: Readonly<Record<RemoteProgram, URL>> = {
  seat: new URL("../launch/main.ts", import.meta.url),
  seatd: new URL("./seatd-entry.ts", import.meta.url),
};

interface SshFixture extends AsyncDisposable {
  readonly env: Environment;
  readonly root: string;
  readonly remotePath: string;
}

async function sshFixture(
  options: { readonly isInteractive?: boolean; readonly exitCode?: number } = {},
): Promise<SshFixture> {
  const root = `/tmp/seatd-ssh-${crypto.randomUUID()}`;
  const remotePath = `${root}/remote/bin:/usr/bin:/bin`;
  const scripts = [
    [`${root}/client/bin/ssh`, SSH],
    [`${root}/remote/bin/seat`, REMOTE_CLI],
    [`${root}/remote/bin/seatd`, REMOTE_CLI],
  ] as const;
  for (const [path, source] of scripts) {
    await Bun.write(path, `#!${RUNTIME}\n${source}`);
    await Bun.$`chmod 755 ${path}`.quiet();
  }
  const env = Object.fromEntries([
    ...Object.entries(Bun.env),
    ["PATH", `${root}/client/bin:/codex-app-only/bin:/usr/bin:/bin`],
    ["SEATD_ROOT", `${root}/no-local-daemon`],
    ["SEATD_SEAT_TOKEN", "local-token-must-stay-local"],
    ["SEATD_SEAT_PATH", "/codex-app-only/bin"],
    ["SSH_FIXTURE_REMOTE_PATH", remotePath],
    ["SSH_FIXTURE_REMOTE_HOME", `${root}/remote/home`],
    ["SSH_FIXTURE_INTERACTIVE", String(Number(options.isInteractive === true))],
    ["SSH_FIXTURE_EXIT", String(options.exitCode ?? 0)],
  ]);
  return {
    root,
    env,
    remotePath,
    [Symbol.asyncDispose]: async (): Promise<void> => {
      await Bun.$`rm -rf ${root}`.quiet();
    },
  };
}

function cliCommand(program: RemoteProgram, args: readonly string[]): readonly string[] {
  return [RUNTIME, Bun.fileURLToPath(ENTRY_PATHS[program]), ...args];
}

async function pipedRemote(
  fixture: SshFixture,
  program: RemoteProgram,
  options: { readonly args: readonly string[]; readonly input?: string },
): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
  const child = Bun.spawn([...cliCommand(program, options.args)], {
    env: fixture.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(options.input ?? "");
  child.stdin.end();
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
}

export { cliCommand, pipedRemote, sshFixture };
