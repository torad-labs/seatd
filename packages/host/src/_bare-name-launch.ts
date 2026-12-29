import { run } from "./posix/_socket-files.ts";

/*
 * A launch of a program by its bare name, for the integration tests of both confinement adapters. A process looks names
 * up on the PATH it started with, so the launch is made by another process, whose PATH holds the program's folder.
 */

const PROGRAM = "seatd-bare-program";

interface BareNameLaunch {
  /** The adapter's file, and the export of it that creates the backend. */
  readonly adapterPath: string;
  readonly create: string;
  readonly workspace: string;
  readonly deniedPath: string;
  /** A folder to put the program in, which only the launching process's PATH names. */
  readonly programs: string;
}

/** What the program printed: `ran it`, once it ran with its argument. */
async function bareNameOutput(launch: BareNameLaunch): Promise<string> {
  const { adapterPath, create, workspace, deniedPath, programs } = launch;
  const path = `${programs}/${PROGRAM}`;
  await Bun.write(path, '#!/bin/sh\necho "ran $1"\n');
  await run(["chmod", "755", path]);
  const spec = {
    argv: [PROGRAM, "it"],
    workspace,
    deniedPaths: [deniedPath],
    homeDir: "/tmp/seatd-k3-contract-home",
  };
  const script = [
    `import { ${create} } from ${JSON.stringify(adapterPath)};`,
    `const proc = await ${create}().spawn(${JSON.stringify(spec)});`,
    "await Bun.write(Bun.stdout, await new Response(proc.stdout).text());",
  ].join("\n");
  const env = Object.fromEntries([["PATH", `${programs}:${Bun.env.PATH}`]]);
  // Never `spawnSync`: the file's tests run side by side, and it can lose the exit of a child another one waits for.
  const launcher = Bun.spawn([process.execPath, "-e", script], { env, stdout: "pipe", stderr: "inherit" });
  return await new Response(launcher.stdout).text();
}

export { bareNameOutput };
