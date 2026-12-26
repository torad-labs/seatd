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
      data(): void {
        transferred.resolve();
      },
    },
  });
  const script = `
    const peer = await Bun.connect({unix: process.argv[1], socket: {data(){}}});
    const writer = Bun.spawn(["/bin/sh", "-c", "printf x; exec cat >/dev/null"], {stdout: peer.fd, stdin: peer.fd});
    writer.unref();
    process.stdin.once("data", () => process.exit(0));
  `;
  const child = Bun.spawn([process.execPath, "-e", script, path], { stdin: "pipe" });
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
    child.stdin.write("exit");
    await child.stdin.flush();
    expect(await child.exited).toBe(0);
    expect(inspect(fd).kind).not.toBe("live");
  } finally {
    child.kill();
    await child.stdin.end();
    server.stop(true);
  }
});
