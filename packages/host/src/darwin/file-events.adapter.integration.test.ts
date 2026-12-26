import { appendFileSync, closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { expect, test } from "../_darwin-tests.ts";
import { watchDarwinFile } from "./file-events.adapter.ts";

test("a write immediately after subscription is retained without a directory change", async () => {
  using cleanup = new DisposableStack();
  const dir = mkdtempSync("/tmp/seatd-notes-");
  cleanup.defer(() => rmSync(dir, { recursive: true }));
  const path = `${dir}/journal`;
  await Bun.write(path, "before");
  const fd = openSync(path, "r");
  cleanup.defer(() => closeSync(fd));
  const note = Promise.withResolvers<void>();
  cleanup.defer(
    watchDarwinFile(fd, (error) => {
      if (error === undefined) {
        note.resolve();
      } else {
        note.reject(error);
      }
    }),
  );
  appendFileSync(path, " after");
  await note.promise;
  expect(await Bun.file(path).text()).toBe("before after");
});
