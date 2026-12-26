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
  const opened = Promise.withResolvers<{ fd: number; socket: Bun.Socket<undefined> }>();
  const transferred = Promise.withResolvers<void>();
  const survived = Promise.withResolvers<void>();
  const server = Bun.listen({
    unix: path,
    socket: {
      open(peer: Bun.Socket<undefined>): void {
        if ("fd" in peer && typeof peer.fd === "number") {
          opened.resolve({ fd: peer.fd, socket: peer });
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
  const script = `
    const peer = await Bun.connect({unix:process.argv[1],socket:{data(){process.exit(0)}}});
    const writer = Bun.spawn([process.execPath, "-e",
      "process.stdout.write(Uint8Array.of(1));process.stdin.once('data',()=>process.stdout.write(Uint8Array.of(2)));process.stdin.on('end',()=>process.exit(0))"
    ],{stdout:peer.fd,stdin:"inherit"});
    writer.unref();
  `;
  const child = Bun.spawn([process.execPath, "-e", script, path], { stdin: "pipe" });
  try {
    const { fd, socket } = await opened.promise;
    const first = inspect(fd);
    let pid: number | undefined;
    if (first.kind === "live") {
      ({ pid } = first.identity);
    } else if (first.kind === "numeric") {
      ({ pid } = first);
    }
    expect(pid).toBe(child.pid);
    await transferred.promise;
    socket.write("exit");
    expect(await child.exited).toBe(0);
    child.stdin.write("still open");
    await child.stdin.flush();
    await survived.promise;
    expect(inspect(fd)).not.toMatchObject({ kind: "live" });
  } finally {
    child.kill();
    await child.stdin.end();
    server.stop(true);
  }
});
