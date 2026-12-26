import { isVersionAsked, ownBuildIdentity, versionText } from "@seatd/protocol/build-identity";
import manifest from "../package.json" with { type: "json" };
import { verifyRoot } from "./adapters/host-files/workflow-files.adapter.ts";
import { fenced } from "./adapters/sqlite/drain.sqlite.ts";
import { WorkflowStore } from "./adapters/sqlite/workflows.sqlite.ts";
import { acquire } from "./composition/platform.ts";
import { programHost } from "./composition/program-host.ts";
import { preparePrograms } from "./composition/programs.ts";
import { requireOwnerEnvironment } from "./control/authority.adapter.ts";
import { client, rootOf, USAGE } from "./control/client.adapter.ts";
import { respond } from "./control/commands.service.ts";
import { serve } from "./control/socket.adapter.ts";
import { confined } from "./run/confined.adapter.ts";
import { Coordinator } from "./run/coordinator.service.ts";

const ROOT_MASK = 0o077;

async function serveWorkflows(root: string, isProgramStore: boolean): Promise<void> {
  process.umask(ROOT_MASK);
  const lease = acquire(root);
  try {
    if (isProgramStore) {
      await preparePrograms(`${root}/workflows.sqlite`);
    }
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
      using _listener = serve(`${root}/workflows.sock`, (request, authenticated, matches) =>
        respond(coordinator, request, authenticated, matches),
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

async function serveCommand(args: readonly string[]): Promise<void> {
  const isProgramStore = args.includes("--programs");
  const flags = args.filter((word) => word !== "--programs");
  if (
    args.length !== flags.length + Number(isProgramStore) ||
    (flags.length > 0 && (flags.length !== 2 || flags[0] !== "--root"))
  ) {
    throw new Error("usage: seatd-workflows [--programs] [--root DIR]");
  }
  const root = await rootOf(flags[1]);
  requireOwnerEnvironment(root);
  await serveWorkflows(verifyRoot(root), isProgramStore);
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
      await Bun.stdout.write(`seatd-workflows [--programs] [--root DIR]\n${USAGE}\n`);
      return;
    }
    await serveCommand(args);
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
