import { isVersionAsked, ownBuildIdentity, versionText } from "@seatd/protocol/build-identity";
import manifest from "../package.json" with { type: "json" };
import { client, USAGE } from "./control/client.adapter.ts";
import { confined } from "./run/confined.adapter.ts";

async function runWorkflowsEntry(args: readonly string[]): Promise<void> {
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

export { runWorkflowsEntry };
