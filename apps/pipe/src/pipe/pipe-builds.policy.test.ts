import { expect, test } from "bun:test";
import { isPipeCandidate, isPipeCommand, pipeBuildsLine } from "./pipe-builds.policy.ts";

const INSTALLED = "/opt/seatd/seatd-pipe";

test("only a replaced executable warns; other paths, and builds that cannot be read, are told as such", () => {
  const line = pipeBuildsLine({
    installed: INSTALLED,
    running: [
      { pid: 41, exe: INSTALLED },
      { pid: 42, exe: `${INSTALLED} (deleted)` },
    ],
  });

  expect(line.status).toBe("warn");
  expect(line.detail).toBe(
    "1 running seatd-pipe process(es) run the installed file as it was before it was replaced on disk (pids 42); 1 run the installed build",
  );
  const others = pipeBuildsLine({
    installed: INSTALLED,
    running: [
      { pid: 41, exe: INSTALLED },
      { pid: 43, exe: undefined },
      { pid: 44, exe: "/home/someone/.local/lib/seatd/seatd-pipe" },
    ],
  });

  expect(others).toMatchObject({
    status: "ok",
    detail:
      "3 running seatd-pipe process(es): 1 run the installed build; 1 run a seatd-pipe installed at another path; 1 cannot be read here (another user's)",
  });

  expect(pipeBuildsLine({ installed: INSTALLED, running: undefined }).detail).toBe(
    "which build each running pipe session runs cannot be read on this system",
  );
});

test("proc-launched seatd-pipe processes are recognized by their exe target without matching unrelated binaries", () => {
  const procMulticall = ["/proc/4100/exe", "pipe", "--check", "antigravity", ""].join("\0");
  const procStandalone = ["/proc/4100/exe", "--agy", ""].join("\0");
  const procDaemon = ["/proc/4100/exe", "daemon", ""].join("\0");
  const directPipe = ["/opt/seatd/seatd-pipe", "--agy", ""].join("\0");
  const directMulticall = ["/opt/seatd/seatd", "pipe", "--agy", ""].join("\0");
  const unrelated = ["/usr/bin/python3", "script.py", ""].join("\0");

  expect(isPipeCandidate(procMulticall)).toBe(true);
  expect(isPipeCandidate(procStandalone)).toBe(true);
  expect(isPipeCandidate(directPipe)).toBe(true);
  expect(isPipeCandidate(directMulticall)).toBe(true);
  expect(isPipeCandidate(unrelated)).toBe(false);

  expect(isPipeCommand(directPipe, undefined)).toBe(true);
  expect(isPipeCommand(directMulticall, undefined)).toBe(true);
  expect(isPipeCommand("/opt/seatd/seatd\0daemon\0", "/opt/seatd/seatd")).toBe(false);

  expect(isPipeCommand(procMulticall, "/opt/seatd/seatd")).toBe(true);
  expect(isPipeCommand(procMulticall, "/opt/seatd/seatd (deleted)")).toBe(true);
  expect(isPipeCommand(procStandalone, "/opt/seatd/seatd-pipe")).toBe(true);
  expect(isPipeCommand(procStandalone, "/opt/seatd/seatd-pipe (deleted)")).toBe(true);
  expect(isPipeCommand(procDaemon, "/opt/seatd/seatd")).toBe(false);
  expect(isPipeCommand(procMulticall, "/usr/bin/python3")).toBe(false);
  expect(isPipeCommand(procStandalone, "/usr/bin/python3")).toBe(false);
  expect(isPipeCommand(procMulticall, undefined)).toBe(false);
  expect(isPipeCommand(procStandalone, undefined)).toBe(false);
});
