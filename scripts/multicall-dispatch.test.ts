import { describe, expect, test } from "bun:test";
import { resolveMulticallDispatch } from "./multicall-dispatch.ts";

test("the workflows applet serves by name; workflow stays with the CLI and retains all arguments", () => {
  const args = ["client", "check", "file with spaces"];
  expect(resolveMulticallDispatch({ argv0: "/bin/seatd-workflows", args })).toEqual({
    applet: "workflows",
    args,
  });
  expect(resolveMulticallDispatch({ argv0: "seatd", args: ["workflows"] })).toEqual({
    applet: "workflows",
    args: [],
  });
  const client = ["workflow", "build", "file with spaces", "-o", "plan.json"];
  expect(resolveMulticallDispatch({ argv0: "seatd", args: client })).toEqual({
    applet: "seatd",
    args: client,
  });
});

describe("multi-call binary dispatch", () => {
  test("dispatches by argv0 symlink basename first without consuming operand arguments", () => {
    expect(resolveMulticallDispatch({ argv0: "/usr/local/lib/seatd/seatd-daemon", args: [] })).toEqual({
      applet: "daemon",
      args: [],
    });
    expect(resolveMulticallDispatch({ argv0: "/usr/local/lib/seatd/seatd-holder", args: [] })).toEqual({
      applet: "holder",
      args: [],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd-pipe", args: ["daemon", "--flag"] })).toEqual({
      applet: "pipe",
      args: ["daemon", "--flag"],
    });
    expect(resolveMulticallDispatch({ argv0: "/home/user/.local/bin/seat", args: ["daemon"] })).toEqual({
      applet: "seat",
      args: ["daemon"],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd-attach", args: ["--safe", "worker"] })).toEqual({
      applet: "attach",
      args: ["--safe", "worker"],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd-send", args: ["worker", "hello"] })).toEqual({
      applet: "send",
      args: ["worker", "hello"],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd-web", args: ["link"] })).toEqual({
      applet: "web",
      args: ["link"],
    });
  });

  test("dispatches subcommands when invoked as seatd or /proc/<pid>/exe and falls back to seatd CLI", () => {
    expect(resolveMulticallDispatch({ argv0: "/proc/4210/exe", args: ["pipe", "--acp"] })).toEqual({
      applet: "pipe",
      args: ["--acp"],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd", args: ["daemon", "--seat-reader"] })).toEqual({
      applet: "daemon",
      args: ["--seat-reader"],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd", args: ["holder"] })).toEqual({
      applet: "holder",
      args: [],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd", args: ["web", "help"] })).toEqual({
      applet: "web",
      args: ["help"],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd", args: ["doctor", "--json"] })).toEqual({
      applet: "seatd",
      args: ["doctor", "--json"],
    });
    expect(resolveMulticallDispatch({ argv0: "seatd", args: ["__proto__"] })).toEqual({
      applet: "seatd",
      args: ["__proto__"],
    });
    expect(resolveMulticallDispatch({ argv0: "/tmp/__proto__", args: ["version"] })).toEqual({
      applet: "seatd",
      args: ["version"],
    });
  });
});
