import { expect, test } from "bun:test";
import { ProcessWatch } from "./process-watch.service.ts";

test("one who waits hears each event until it leaves, and then nothing", () => {
  const watch = new ProcessWatch("watch");
  let heard = 0;
  const leave = watch.onEvent(() => {
    heard += 1;
  });
  const event = { kind: "exited", pid: 1, code: 0, signal: null, at: 1 } as const;
  watch.add(event);
  expect(heard).toBe(1);
  leave();
  watch.add(event);
  expect(heard).toBe(1);
});
