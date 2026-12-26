import { expect, test } from "bun:test";
import { ofThisPlatform } from "./_platform-tests.ts";
import { createDarwinProcessFacts } from "./darwin/process-facts.adapter.ts";
import { darwinPeerInspector } from "./darwin/socket-peer.adapter.ts";
import { createLinuxProcessFacts } from "./linux/process-facts.adapter.ts";
import { linuxPeerInspector } from "./linux/socket-peer.adapter.ts";
import type { InspectPeer } from "./socket-peer.port.ts";

const inspect = ofThisPlatform<() => InspectPeer>({
  linux: () => linuxPeerInspector(createLinuxProcessFacts()),
  darwin: () => darwinPeerInspector(createDarwinProcessFacts()),
})();

test("a transferred descriptor still names its connector, never its surviving writer", async () => {
  const path = `/tmp/peer-${crypto.randomUUID()}.sock`;
  const opened = Promise.withResolvers<number>();
  const transferred = Promise.withResolvers<void>();
  const survived = Promise.withResolvers<void>();
  const server = Bun.listen({
    unix: path,
    socket: {
      open(peer: Bun.Socket<undefined>): void {
        if ("fd" in peer && typeof peer.fd === "number") {
          opened.resolve(peer.fd);
        } else {
          opened.reject(new Error("missing Unix socket descriptor"));
        }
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
    writer.unref();
  `;
  const child = Bun.spawn([process.execPath, "-e", script, path, writer, controlPath]);
  try {
    const fd = await opened.promise;
    const first = inspect(fd);
    let pid: number | undefined;
    if (first.kind === "live") {
      ({ pid } = first.identity);
    } else if (first.kind === "numeric") {
      ({ pid } = first);
    }
    expect(pid).toBe(child.pid);
    await transferred.promise;
    const gate = await control.promise;
    child.kill("SIGKILL");
    await child.exited;
    gate.write("still open");
    await survived.promise;
    expect(inspect(fd, first)).not.toMatchObject({ kind: "live" });
  } finally {
    child.kill();
    signal.stop(true);
    server.stop(true);
  }
});
