import { expect, test } from "bun:test";
import { withDaemon } from "./bench-fleet-daemon.ts";

test("a fresh benchmark home accepts an authenticated roster read and disappears on shutdown", async () => {
  const { signal } = new AbortController();
  const { daemon, report } = await withDaemon(signal, async ({ home, connect }) => {
    const host = await connect();
    const result = await host.list();
    expect(result).toMatchObject({ ok: true, value: { seats: [] } });
    return { home, host };
  });
  expect(daemon.exitCode).toBe(0);
  expect(report.host.isOpen).toBe(false);
  await expect(Bun.file(report.home).stat()).rejects.toMatchObject({ code: "ENOENT" });
});

test("interrupting setup before the first handshake removes the private home", async () => {
  const controller = new AbortController();
  let directory = "";
  const setup = withDaemon(controller.signal, ({ home, connect }) => {
    directory = home;
    controller.abort(new Error("interrupted"));
    return connect();
  });
  await expect(setup).rejects.toThrow("interrupted");
  await expect(Bun.file(directory).stat()).rejects.toMatchObject({ code: "ENOENT" });
});
