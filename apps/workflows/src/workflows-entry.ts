import { isVersionAsked, ownBuildIdentity, versionText } from "@seatd/protocol/build-identity";
import manifest from "../package.json" with { type: "json" };
import { verifyRoot } from "./adapters/host-files/workflow-files.adapter.ts";
import { fenced } from "./adapters/sqlite/drain.sqlite.ts";
import { WorkflowStore } from "./adapters/sqlite/workflows.sqlite.ts";
import { acquire } from "./composition/platform.ts";
import { programHost } from "./composition/program-host.ts";
import { client, rootOf, USAGE } from "./control/client.adapter.ts";
import { respond } from "./control/commands.service.ts";
import { serve } from "./control/socket.adapter.ts";
import { confined } from "./run/confined.adapter.ts";
import { Coordinator } from "./run/coordinator.service.ts";

const ROOT_MASK = 0o077;

async function serveWorkflows(root: string): Promise<void> {
  process.umask(ROOT_MASK);
  const lease = acquire(root);
  try {
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const stop = Promise.withResolvers<void>();
    const finish = (): void => stop.resolve();
    process.on("SIGTERM", finish);
    process.on("SIGINT", finish);
    try {
      if (fenced(store.db)) {
        using _programs = programHost(store, root, { failed: stop.reject });
        await stop.promise;
        return;
      }
      const coordinator = new Coordinator(store, root);
      using _listener = serve(`${root}/workflows.sock`, (request, authenticated) =>
        respond(coordinator, request, authenticated),
      );
      try {
        coordinator.start(stop.reject);
        await stop.promise;
      } finally {
        await coordinator.stop();
      }
    } finally {
      process.off("SIGTERM", finish);
      process.off("SIGINT", finish);
    }
  } finally {
    lease.release();
  }
}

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
      await Bun.stdout.write(`seatd-workflows [--root DIR]\n${USAGE}\n`);
      return;
    }
    if (args.length > 0 && (args.length !== 2 || args[0] !== "--root")) {
      throw new Error("usage: seatd-workflows [--root DIR]");
    }
    await serveWorkflows(verifyRoot(await rootOf(args[1])));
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
