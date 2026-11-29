import type { HostPlatform } from "./host-platform.ts";

/*
 * Each platform's signals by name with their numbers (.dev/plans/macos-support, milestone 07), so a program a signal
 * ended exits with 128 and its own number, as a shell gives it, and a signal is sent on by the number the host knows
 * it by. The first few are POSIX's and the same everywhere; past them Linux and macOS number differently. Each table
 * is checked against the running host's own numbers by linux/ and darwin/signal-numbers.integration.test.ts.
 */

/** A signal's name with the number a platform gives it. */
interface Signal {
  readonly name: string;
  readonly number: number;
}

/**
 * Linux's standard signals (`signal(7)`, x86-64 and arm64). `SIGIOT` and `SIGPOLL` are other names of `SIGABRT` and
 * `SIGIO`, and `SIGUNUSED` of `SIGSYS`, which a runtime may report instead.
 */
const LINUX: readonly Signal[] = [
  { name: "SIGHUP", number: 1 },
  { name: "SIGINT", number: 2 },
  { name: "SIGQUIT", number: 3 },
  { name: "SIGILL", number: 4 },
  { name: "SIGTRAP", number: 5 },
  { name: "SIGABRT", number: 6 },
  { name: "SIGIOT", number: 6 },
  { name: "SIGBUS", number: 7 },
  { name: "SIGFPE", number: 8 },
  { name: "SIGKILL", number: 9 },
  { name: "SIGUSR1", number: 10 },
  { name: "SIGSEGV", number: 11 },
  { name: "SIGUSR2", number: 12 },
  { name: "SIGPIPE", number: 13 },
  { name: "SIGALRM", number: 14 },
  { name: "SIGTERM", number: 15 },
  { name: "SIGSTKFLT", number: 16 },
  { name: "SIGCHLD", number: 17 },
  { name: "SIGCONT", number: 18 },
  { name: "SIGSTOP", number: 19 },
  { name: "SIGTSTP", number: 20 },
  { name: "SIGTTIN", number: 21 },
  { name: "SIGTTOU", number: 22 },
  { name: "SIGURG", number: 23 },
  { name: "SIGXCPU", number: 24 },
  { name: "SIGXFSZ", number: 25 },
  { name: "SIGVTALRM", number: 26 },
  { name: "SIGPROF", number: 27 },
  { name: "SIGWINCH", number: 28 },
  { name: "SIGIO", number: 29 },
  { name: "SIGPOLL", number: 29 },
  { name: "SIGPWR", number: 30 },
  { name: "SIGSYS", number: 31 },
  { name: "SIGUNUSED", number: 31 },
];

/**
 * macOS's signals (`sys/signal.h`, arm64 and x86-64). `SIGIOT` is another name of `SIGABRT`. `SIGEMT` is one Bun
 * has no name for: it reports a program that signal ended by the number, `7` (Bun 1.4.3 on macOS 15.6).
 */
const DARWIN: readonly Signal[] = [
  { name: "SIGHUP", number: 1 },
  { name: "SIGINT", number: 2 },
  { name: "SIGQUIT", number: 3 },
  { name: "SIGILL", number: 4 },
  { name: "SIGTRAP", number: 5 },
  { name: "SIGABRT", number: 6 },
  { name: "SIGIOT", number: 6 },
  { name: "SIGEMT", number: 7 },
  { name: "SIGFPE", number: 8 },
  { name: "SIGKILL", number: 9 },
  { name: "SIGBUS", number: 10 },
  { name: "SIGSEGV", number: 11 },
  { name: "SIGSYS", number: 12 },
  { name: "SIGPIPE", number: 13 },
  { name: "SIGALRM", number: 14 },
  { name: "SIGTERM", number: 15 },
  { name: "SIGURG", number: 16 },
  { name: "SIGSTOP", number: 17 },
  { name: "SIGTSTP", number: 18 },
  { name: "SIGCONT", number: 19 },
  { name: "SIGCHLD", number: 20 },
  { name: "SIGTTIN", number: 21 },
  { name: "SIGTTOU", number: 22 },
  { name: "SIGIO", number: 23 },
  { name: "SIGXCPU", number: 24 },
  { name: "SIGXFSZ", number: 25 },
  { name: "SIGVTALRM", number: 26 },
  { name: "SIGPROF", number: 27 },
  { name: "SIGWINCH", number: 28 },
  { name: "SIGINFO", number: 29 },
  { name: "SIGUSR1", number: 30 },
  { name: "SIGUSR2", number: 31 },
];

const TABLES: Readonly<Record<HostPlatform, ReadonlyMap<string, number>>> = {
  linux: new Map(LINUX.map((signal) => [signal.name, signal.number])),
  darwin: new Map(DARWIN.map((signal) => [signal.name, signal.number])),
};

/** The platform's signals by name, each with the number the platform gives it. */
export function signalNumbersOf(platform: HostPlatform): ReadonlyMap<string, number> {
  return TABLES[platform];
}
