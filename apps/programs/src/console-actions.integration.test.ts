import { expect, test } from "bun:test";

test("a reply being typed stays, and can still be sent, while its run moves on", async () => {
  const page = Bun.spawn([process.execPath, `${import.meta.dir}/_console-page.js`], { stdout: "pipe" });
  expect(await new Response(page.stdout).json()).toEqual({
    typed: "keep going",
    sent: { id: "batch", action: "send", name: "worker", episode: "seat_1", text: "keep going" },
    left: 0,
  });
});
