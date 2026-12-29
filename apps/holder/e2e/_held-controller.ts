import { encodeHello, encodeSpawn } from "@seatd/holder-protocol/holder-encoders";
import { HOLDER_PROTOCOL_VERSION } from "@seatd/holder-protocol/holder-protocol";
import { connect, controllerOf, outputOf } from "./_holder-controller.ts";
import { startHolder, within } from "./_running-holder.ts";

async function tryOuter(root: string): Promise<void> {
  const peer = await connect(`${root}/holder.sock`);
  const token = await Bun.file(`${root}/holder.token`).text();
  // Use the same protected handshake as a legitimate controller, including the challenge response.
  peer.send(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token, capabilities: [] }));
  await within(peer.closed, "the outer holder to reject its child");
  if (peer.messages.some((message) => message.kind === "welcome")) {
    throw new Error("the held process took control");
  }
}

async function runNested(root: string): Promise<void> {
  const nested = await startHolder(root);
  try {
    const controller = await controllerOf(nested);
    controller.send(
      encodeSpawn({
        request: 1,
        argv: ["/bin/echo", "nested-output"],
        cwd: "/tmp",
        env: {},
        cols: 80,
        rows: 24,
        terminalName: "xterm-256color",
        tag: { seat: "nested" },
      }),
    );
    const result = await controller.waitFor((message) => message.kind === "exited");
    if (result.kind !== "exited" || result.code !== 0) {
      throw new Error("nested terminal failed");
    }
    process.stdout.write(outputOf(controller.messages, { id: result.id }));
  } finally {
    nested.signal("SIGTERM");
    await nested.exited;
  }
}

const [, , outerRoot, nestedRoot]: string[] = process.argv;
if (outerRoot === undefined || nestedRoot === undefined) {
  throw new Error("missing holder roots");
}
const input = Bun.stdin.stream().getReader();
process.stdout.write("held-ready\n");
await input.read();
await tryOuter(outerRoot);
process.stdout.write("takeover-refused\n");
await input.read();
await runNested(nestedRoot);
input.releaseLock();
