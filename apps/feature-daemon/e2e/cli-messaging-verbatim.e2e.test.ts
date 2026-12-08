import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { bootWithWorkDir, declareArgs, jsonOf, LONG_TEST_TIMEOUT_MS, seatd } from "./_cli.ts";
import { appendTo, BUILDER_SESSION, createFleetWorld, userTurn } from "./_fleet.ts";
import { claudeTranscriptPath, drive, scriptOf, unwrap } from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/*
 * `seatd sendMessage --verbatim`: a person's own turn, by command, through a real daemon to a seat resumed into a
 * Claude session whose transcript is on disk (15-fleet-commands.md section 4.3). A person's words
 * from the app reach a session whole, as they were written, never half-typed (November 19, 2026).
 */

const HIS_WORDS = "hello\nbuilder";
/** The program echoes the paste on one row, as a TUI draws a short multi-line paste, then clears on Enter. */
const ECHO_SCRIPT: readonly string[] = [`ok\r\n${CLEAR_SCREEN}`, "hello builder", CLEAR_SCREEN];
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

const world = createFleetWorld();
afterEach(world.runAll);

test(
  "a verbatim message is pasted whole, newlines kept and unstamped, and --wait confirms it from the transcript",
  async () => {
    const { daemon, workDir, transcriptHome } = await bootWithWorkDir(world, {
      scriptFor: scriptOf(ECHO_SCRIPT),
      storage: "sqlite-file",
    });
    const transcript = claudeTranscriptPath({ transcriptHome, workDir, sessionId: BUILDER_SESSION });
    await Bun.write(transcript, userTurn("an earlier note"));
    const declared = await seatd(
      daemon,
      declareArgs("builder-a", { workDir, extra: ["--harness-session", BUILDER_SESSION] }),
    );
    expect(declared.exitCode).toBe(0);
    unwrap(await daemon.host.resume("builder-a"));

    const waiting = seatd(daemon, ["--json", "sendMessage", "builder-a", "--verbatim", "--wait"], {
      stdin: HIS_WORDS,
    });
    const pasted = (): true | undefined => {
      if (
        daemon.recording.typedInto("builder-a").join("").includes(`${PASTE_START}${HIS_WORDS}${PASTE_END}`)
      ) {
        return true;
      }
      return undefined;
    };
    await awaitValue(daemon, pasted, { what: "his words pasted into the seat as one paste" });
    await appendTo(transcript, userTurn(HIS_WORDS));
    const sent = await drive(daemon.root, waiting);

    expect(sent.exitCode).toBe(0);
    expect(jsonOf(sent).result).toMatchObject({ state: "confirmed", text: HIS_WORDS });
    const typed = daemon.recording.typedInto("builder-a").join("");
    expect(typed).not.toContain("host:");
    expect(typed.split(HIS_WORDS)).toHaveLength(2);
  },
  LONG_TEST_TIMEOUT_MS,
);
