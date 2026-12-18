import { afterEach, expect, test } from "bun:test";
import { withinDeadline } from "./_browser-observed.adapter.ts";

const LIMIT_MS = 300;
const groups: number[] = [];

afterEach(() => {
  for (const pid of groups.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
        throw error;
      }
    }
  }
});

/** A shell that exits at once, leaving a background child holding its output open: the case a drain can meet. */
function outputHeldOpen(): Bun.Subprocess<"ignore", "pipe", "ignore"> {
  const shell = Bun.spawn(["/bin/sh", "-c", "sleep 30 & exit 0"], {
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  groups.push(shell.pid);
  return shell;
}

test("a fixture wait still open at its deadline fails, naming what it waited for", async () => {
  const shell = outputHeldOpen();
  expect(await shell.exited).toBe(0);

  const read = withinDeadline(new Response(shell.stdout).text(), {
    limitMs: LIMIT_MS,
    description: "the output of sh, which its background sleep holds",
  });

  await expect(read).rejects.toThrow(
    `Still waiting after ${LIMIT_MS} ms for the output of sh, which its background sleep holds`,
  );
});

test("a fixture wait that ends within its deadline gives its own result", async () => {
  const shell = Bun.spawn(["/bin/sh", "-c", "printf done"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });

  const read = withinDeadline(new Response(shell.stdout).text(), {
    limitMs: 10_000,
    description: "the output of sh",
  });

  expect(await read).toBe("done");
});
