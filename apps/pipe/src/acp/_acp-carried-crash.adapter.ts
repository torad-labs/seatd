/*
 * A translator's death in the middle of a Stop, for the carried-launch tests' own translator process
 * (`_acp-carried-translator-child.ts`): the one place where that process is made to end itself. It dies at the
 * system's own edge, where the stop's signal is handed to the host, so nothing of seatd-pipe's own is replaced.
 */

/**
 * From now on this process dies, as SIGKILL ends one, where it hands a group its stop signal: before the signal is
 * sent, or after it was and before the call returns. Every other signal is sent as it always is.
 */
function dieAtSignal(at: "beforeSignal" | "afterSignal"): void {
  const send = process.kill.bind(process);
  process.kill = (pid: number, signal?: string | number): true => {
    if (signal === "SIGTERM" && pid < 0) {
      if (at === "afterSignal") {
        send(pid, signal);
      }
      send(process.pid, "SIGKILL");
    }
    return send(pid, signal);
  };
}

export { dieAtSignal };
