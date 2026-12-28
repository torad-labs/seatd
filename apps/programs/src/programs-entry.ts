import { isVersionAsked, ownBuildIdentity, versionText } from "@seatd/protocol/build-identity";
import manifest from "../package.json" with { type: "json" };
import { runConsole } from "./console.ts";
import { client, flag, rootOf, USAGE } from "./control/client.adapter.ts";
import { confined } from "./run/confined.adapter.ts";

async function consoleCommand(options: string[]): Promise<void> {
  const path = flag(options, "--root");
  const role = flag(options, "--role");
  if (options.length > 0 || (path !== undefined && !path.startsWith("/"))) {
    throw new Error("Usage: seatd console [--root DIR] [--role ROLE] (DIR must be absolute)");
  }
  const operands = [await rootOf(path)];
  if (role !== undefined) {
    operands.push(role);
  }
  await runConsole(operands);
}

async function runProgramsEntry(args: readonly string[]): Promise<void> {
  try {
    const internal = confined(args);
    if (internal !== undefined) {
      await internal;
      return;
    }
    if (isVersionAsked(args)) {
      await Bun.stdout.write(versionText(ownBuildIdentity(Bun.version), manifest.version));
      return;
    }
    if (args[0] === "console") {
      await consoleCommand(args.slice(1));
      return;
    }
    if (args[0] === "client") {
      const result = await client(args.slice(1));
      if (typeof result === "string") {
        await Bun.stdout.write(`${result}\n`);
      } else {
        await Bun.stdout.write(`${JSON.stringify(result)}\n`);
      }
      return;
    }
    if (args[0] === "--help" || args[0] === "-h") {
      await Bun.stdout.write(`seatd workflow\n${USAGE}\n`);
      return;
    }
    throw new Error("Programs run inside seatd. Use seatd run <program.ts | plan.json | command>.");
  } catch (error) {
    if (error instanceof Error) {
      await Bun.stderr.write(`${error.message}\n`);
    } else {
      await Bun.stderr.write("workflow command failed\n");
    }
    process.exitCode = 1;
  }
}

export { runProgramsEntry };
