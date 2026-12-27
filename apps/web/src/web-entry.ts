import { isVersionAsked, ownBuildIdentity, versionText } from "@seatd/protocol/build-identity";
import manifest from "../package.json" with { type: "json" };
import page from "./browser/terminal.html";
import { requestWebLink, revokeWebAccess, webStatus } from "./control/web-control-client.adapter.ts";
import { WebAlreadyRunning } from "./control/web-control-server.adapter.ts";
import { startGateway } from "./server/gateway.adapter.ts";
import { parseWebOptions, WEB_USAGE } from "./web-options.policy.ts";
import { webRoot } from "./web-root.adapter.ts";

async function startWeb(args: readonly string[]): Promise<void> {
  const options = parseWebOptions(args);
  if (options.action === "help") {
    console.log(WEB_USAGE);
    return;
  }
  const rootDir = await webRoot(options.root);
  if (options.action === "link") {
    const link = await requestWebLink({ rootDir, role: options.role, isControl: options.isControl });
    console.log(link.url);
    return;
  }
  if (options.action === "revoke") {
    const count = await revokeWebAccess({ rootDir });
    console.log(`Revoked ${count} browser invitation(s) and session(s). Seats keep running.`);
    return;
  }
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  try {
    gateway = await startGateway({
      rootDir,
      hostname: options.hostname,
      port: options.port,
      publicOrigin: options.publicOrigin,
      page,
    });
  } catch (error) {
    if (!(error instanceof WebAlreadyRunning)) {
      throw error;
    }
    const active = await webStatus(rootDir);
    const where = `seatd-web is serving ${active.hostname}:${active.port} at ${active.publicOrigin}. Use seatd-web link --root ${JSON.stringify(rootDir)} for access.`;
    if (
      active.hostname !== options.hostname ||
      active.port !== options.port ||
      active.publicOrigin !== new URL(options.publicOrigin).origin
    ) {
      throw new Error(
        `${where} To serve a different daemon, select its --root. Existing viewers remain connected.`,
        { cause: error },
      );
    }
    console.log(where);
    return;
  }
  console.log(
    `seatd-web listening at ${options.hostname}:${gateway.port}; public origin ${options.publicOrigin}`,
  );
  let isStopping = false;
  const stop = (): void => {
    if (isStopping) {
      return;
    }
    isStopping = true;
    gateway.stop().catch((error: unknown) => {
      console.error(String(error));
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function runWebEntry(args: readonly string[]): Promise<void> {
  if (isVersionAsked(args)) {
    await Bun.stdout.write(versionText(ownBuildIdentity(Bun.version), manifest.version));
    return;
  }
  try {
    await startWeb(args);
  } catch (error) {
    if (error instanceof Error) {
      console.error(error.message);
    } else {
      console.error(String(error));
    }
    process.exitCode = 1;
  }
}

export { runWebEntry };
