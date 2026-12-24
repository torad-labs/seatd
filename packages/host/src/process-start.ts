/** The forms a program records a start in when its profile names none: the start itself. */
const AS_ITSELF: readonly StartForm[] = ["start"];
/** At most 32 digits, as the wire's `procStart` (packages/protocol/src/verb-seat-process-check.ts). */
const PROCESS_START = /^[1-9]\d{0,31}$/u;

declare const processStartBrand: unique symbol;

function isProcessStart(text: string): text is ProcessStart {
  return PROCESS_START.test(text);
}

/**
 * One life of one pid on this host: an opaque positive decimal, compared for equality and never computed with. On
 * Linux it is the start time in clock ticks since boot, as `/proc/<pid>/stat` writes it; macOS gives its own
 * (.dev/plans/macos-support, milestone 09). It is the wire's `procStart`, unchanged.
 */
export type ProcessStart = string & { readonly [processStartBrand]: "ProcessStart" };

/** The start this text writes, or undefined for text that is not one. */
export function parseProcessStart(text: string): ProcessStart | undefined {
  if (isProcessStart(text)) {
    return text;
  }
  return undefined;
}

/**
 * A form a program may write a process's start in, which seatd compares with its own (harness profile data's
 * `procStartForms`): `start` is the host's ProcessStart as it is, which on Linux is what /proc/<pid>/stat writes;
 * `utc-ctime-seconds` is the start's second as C's ctime writes it in UTC, "Sat Nov 21 16:22:33 2026", which is what
 * `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>` prints on macOS (.dev/plans/macos-support, milestone 09).
 */
export type StartForm = "start" | "utc-ctime-seconds";

/**
 * Whether `recorded`, a start a program wrote, is `start` in one of `forms` as this host writes them (`startAs`, from
 * the host's ProcessFacts). A form the host cannot write matches nothing; no forms named is the start itself.
 */
export function isRecordedStart(
  recorded: unknown,
  request: {
    readonly start: ProcessStart;
    readonly forms?: readonly StartForm[] | undefined;
    startAs(start: ProcessStart, form: StartForm): string | undefined;
  },
): boolean {
  const forms = request.forms ?? AS_ITSELF;
  return (
    typeof recorded === "string" && forms.some((form) => request.startAs(request.start, form) === recorded)
  );
}

/** A start written only as itself: a host whose starts no program records in another form, as Linux's. */
export function startAsItself(start: ProcessStart, form: StartForm): string | undefined {
  if (form === "start") {
    return start;
  }
  return undefined;
}

/** A start the host wrote in UTC ctime (`startAs`'s `utc-ctime-seconds`), in ms; undefined for none or no date. */
export function wallClockMsOf(written: string | undefined): number | undefined {
  if (written === undefined) {
    return undefined;
  }
  const startedAtMs = Date.parse(`${written} UTC`);
  if (!Number.isFinite(startedAtMs)) {
    return undefined;
  }
  return startedAtMs;
}
