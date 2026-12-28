import type { JsonObject } from "@seatd/protocol/json-value.types";
import { type InboxStatusResult, inboxStatusJson } from "@seatd/protocol/verb-inbox-status";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import {
  resendArgv,
  resendLead,
  resendTextWithoutWords,
  uncertainHeadline,
  uncertainWhy,
} from "../cli/inbox-outcome.policy.ts";
import { type Printable, printErr } from "../cli/report.service.ts";
import { markLine } from "../style/blocks.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { InboxCommand } from "./inbox-command.policy.ts";
import {
  detailOf,
  type InboxDrawn,
  reportInboxError,
  reportInboxOk,
  textFieldOf,
} from "./inbox-report.service.ts";

/*
 * `seatd inbox status <seat> <id>`: how one message stands or ended, read from the daemon's store over `seatd.sock`
 * (`inboxStatus`), so it answers after the seat ended too. It prints every answer seatd gave for the message, oldest
 * first. A message that ended `uncertain` may not have been read, and is said as `inbox send --wait` says it, exit
 * 6 with the command that sends it again, less the text: seatd keeps no text of a message that is over.
 */

type Found = Extract<InboxStatusResult, { readonly kind: "found" }>;

/** seatd keeps the words only while the message is not over, so the command has a place for them. */
const NO_TEXT_KEPT = "seatd keeps no text of a message that is over, so the words are yours to give.";

/** One answer as a row: its receipt, then the reason and the detail the daemon gave, where it gave them. */
function answerRow(answer: JsonObject): Printable {
  const notes = [textFieldOf(answer, "reason"), textFieldOf(answer, "detail")].filter(
    (note) => note.length > 0,
  );
  if (notes.length === 0) {
    return ["  ", textFieldOf(answer, "receipt")];
  }
  return ["  ", textFieldOf(answer, "receipt"), toned("dim", ` (${notes.join(": ")})`)];
}

/** Whether seatd is done with the message: it keeps the sent words until then. */
function standingOf(found: Found): "over" | "not over" {
  if (found.sent === undefined) {
    return "over";
  }
  return "not over";
}

/** The message ended `uncertain`: what `inbox send --wait` says of it, with a place where the text goes. */
function reportUncertainStatus(input: {
  readonly command: InboxCommand;
  readonly found: Found;
  readonly last: JsonObject;
  readonly drawn: InboxDrawn;
}): typeof EXIT_CODE.maybeUnread {
  const { command, found, last, drawn } = input;
  const { seat } = command;
  const reason = textFieldOf(last, "reason");
  const detail = detailOf(last);
  // A status read says nothing of how the message was sent, so the command is a plain send that waits.
  const resend = { ...command, fromLabel: undefined, isProgram: false, isNow: false, isWaiting: true };
  const lead = resendLead(seat, reason);
  if (command.isJson) {
    drawn.output.out(
      JSON.stringify({
        ok: false,
        command: "inbox",
        action: command.action,
        error: "UNCERTAIN",
        reason,
        hint: `${NO_TEXT_KEPT} ${lead} ${resendTextWithoutWords(resend)}`,
        result: { ...inboxStatusJson(found), receipt: "uncertain", resend: resendArgv(resend) },
      }),
    );
    return EXIT_CODE.maybeUnread;
  }
  const lines: Printable[] = [
    markLine({
      look: drawn.errLook,
      isDone: false,
      text: [toned("bad", uncertainHeadline({ seat, id: found.id }))],
    }),
    `  ${uncertainWhy({ seat, reason, detail })}`,
    `  ${NO_TEXT_KEPT}`,
    `  ${lead}`,
    `    ${resendTextWithoutWords(resend)}`,
  ];
  for (const line of lines) {
    printErr(drawn.output, line);
  }
  return EXIT_CODE.maybeUnread;
}

function reportFound(input: {
  readonly command: InboxCommand;
  readonly found: Found;
  readonly drawn: InboxDrawn;
}): typeof EXIT_CODE.ok | typeof EXIT_CODE.maybeUnread {
  const { command, found, drawn } = input;
  const last = found.answers.at(-1) ?? {};
  const receipt = textFieldOf(last, "receipt");
  if (receipt === "uncertain") {
    return reportUncertainStatus({ command, found, last, drawn });
  }
  return reportInboxOk({
    command,
    result: { ...inboxStatusJson(found), receipt },
    lines: [
      [
        toned("name", command.seat),
        " ",
        toned("accent", found.id),
        ` ${receipt} `,
        toned("dim", `(${standingOf(found)})`),
      ],
      ...found.answers.map(answerRow),
    ],
    output: drawn.output,
  });
}

/** Runs `inbox status`: one read of the daemon's store, said as it stands. */
async function executeStatus(
  input: { readonly command: InboxCommand; readonly environment: CliEnvironment } & InboxDrawn,
): Promise<number> {
  const { command, environment, output, errLook } = input;
  const id = command.messageId ?? "";
  const connected = await connectToDaemon({ env: environment.env, rootFlag: command.root });
  if (!connected.ok) {
    return reportInboxError({ command, failure: connected.error, output, look: errLook });
  }
  const status = await connected.value.inboxStatus(command.seat, id);
  connected.value.close();
  if (!status.ok) {
    return reportInboxError({ command, failure: failureOf(status.error), output, look: errLook });
  }
  if (status.value.kind === "refused") {
    return reportInboxError({
      command,
      failure: {
        error: "REFUSED",
        reason: `unknown-id: seatd holds no message ${id} for ${command.seat}, either never stored or past its keeping`,
        exitCode: EXIT_CODE.unknown,
      },
      output,
      look: errLook,
    });
  }
  return reportFound({ command, found: status.value, drawn: input });
}

export { executeStatus };
