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
  // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
  const leftBehind = await Bun.file(report.home)
    .stat()
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(leftBehind).toMatchObject({ code: "ENOENT" });
});

test("interrupting setup before the first handshake removes the private home", async () => {
  const controller = new AbortController();
  let directory = "";
  const setup = withDaemon(controller.signal, ({ home, connect }) => {
    directory = home;
    controller.abort(new Error("interrupted"));
    return connect();
  });
  // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
  const failure = await setup.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toMatchObject({ message: expect.stringContaining("interrupted") });
  // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
  const leftBehind = await Bun.file(directory)
    .stat()
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(leftBehind).toMatchObject({ code: "ENOENT" });
});
