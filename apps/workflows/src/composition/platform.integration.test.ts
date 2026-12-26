import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { watchEndpoint } from "./platform.ts";

test("a write immediately after subscription is retained without a directory change", async () => {
  using cleanup = new DisposableStack();
  using dir = replayDirectory();
  const path = `${dir.path}/journal.ndjson`;
  await Bun.write(path, "before");
  const note = Promise.withResolvers<void>();
  cleanup.defer(
    watchEndpoint(dir.path, (error) => {
      if (error === undefined) {
        note.resolve();
      } else {
        note.reject(error);
      }
    }),
  );
  await Bun.write(path, "before after");
  await note.promise;
  expect(await Bun.file(path).text()).toBe("before after");
});
