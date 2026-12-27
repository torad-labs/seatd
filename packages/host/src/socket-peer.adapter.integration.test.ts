import { expect, test } from "bun:test";
import { ofThisPlatform } from "./_platform-tests.ts";
import { type ControlPeer, capturePeer } from "./control-peer.ts";
import { createDarwinProcessFacts } from "./darwin/process-facts.adapter.ts";
import { darwinPeerInspector } from "./darwin/socket-peer.adapter.ts";
import { createLinuxProcessFacts } from "./linux/process-facts.adapter.ts";
import { linuxPeerInspector, linuxPeerSupport } from "./linux/socket-peer.adapter.ts";
import type { InspectPeer } from "./socket-peer.port.ts";

const inspect = ofThisPlatform<() => InspectPeer>({
  linux: () => linuxPeerInspector(createLinuxProcessFacts()),
  darwin: () => darwinPeerInspector(createDarwinProcessFacts()),
})();

// If a transfer changes the kernel peer, authority must be refused rather
// than following the descriptor. Otherwise the original identity must survive.
function expectedPeer(fd: number, first: ControlPeer): ControlPeer | undefined {
  const current = inspect(fd);
  if (
    (current.kind === "live" &&
      current.identity.pid === first.pid &&
      current.identity.start === first.start) ||
    (current.kind === "numeric" &&
      first.numeric &&
      current.pid === first.pid &&
      current.observedStart === first.start)
  ) {
    return first;
  }
  return undefined;
}

function transferredPeer(identify: () => ControlPeer): ControlPeer | undefined {
  try {
    return identify();
  } catch (error) {
    if (error instanceof Error && error.message === "Control requires an identifiable socket peer") {
      return undefined;
    }
    throw error;
  }
}

test("a transferred descriptor still names its connector, never its surviving writer", async () => {
  const path = `/tmp/peer-${crypto.randomUUID()}.sock`;
  const opened = Promise.withResolvers<{ identify(): ControlPeer; fd: number }>();
  const transferred = Promise.withResolvers<void>();
  const survived = Promise.withResolvers<void>();
  const server = Bun.listen({
    unix: path,
    socket: {
      open(peer: Bun.Socket<undefined>): void {
        if (!("fd" in peer) || typeof peer.fd !== "number") {
          throw new Error("Missing socket descriptor");
        }
        opened.resolve({ identify: capturePeer(peer, inspect), fd: peer.fd });
      },
      data(_socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        if (chunk[0] === 1) {
          transferred.resolve();
        } else {
          survived.resolve();
        }
      },
    },
  });
  const control = Promise.withResolvers<Bun.Socket<undefined>>();
  const controlPath = `${path}.control`;
  const signal = Bun.listen({
    unix: controlPath,
    socket: {
      open(socket: Bun.Socket<undefined>): void {
        control.resolve(socket);
      },
      data(): void {
        // This gate only sends to the writer.
      },
    },
  });
  const writer = `
    const signal = await Bun.connect({unix:process.argv[1],socket:{data(){process.stdout.write(Uint8Array.of(2));},close(){process.exit(0)}}});
    process.stdout.write(Uint8Array.of(1));
  `;
  const script = `
    const peer = await Bun.connect({unix:process.argv[1],socket:{data(){}}});
    const writer = Bun.spawn([process.execPath,"-e",process.argv[2],process.argv[3]],{stdout:peer.fd,stdin:"ignore"});
    await writer.exited;
  `;
  const child = Bun.spawn([process.execPath, "-e", script, path, writer, controlPath]);
  try {
    const { identify, fd } = await opened.promise;
    const first = identify();
    const legacy = ofThisPlatform({
      linux: () => linuxPeerSupport(createLinuxProcessFacts()) === "legacy",
      darwin: () => false,
    })();
    expect(first).toEqual({ pid: child.pid, start: expect.any(String), ...(legacy && { numeric: true }) });
    await transferred.promise;
    expect(transferredPeer(identify)).toEqual(expectedPeer(fd, first));
    const gate = await control.promise;
    child.kill("SIGKILL");
    await child.exited;
    gate.write("still open");
    await survived.promise;
    expect(identify).toThrow("Control requires an identifiable socket peer");
  } finally {
    child.kill();
    signal.stop(true);
    server.stop(true);
  }
});
