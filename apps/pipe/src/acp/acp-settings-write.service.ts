import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { flagWriteOf } from "./acp-flag-settings.policy.ts";
import { recordField } from "./acp-json.policy.ts";
import {
  type LeftOutRule,
  launchRulesOf,
  leftOutNoticeOf,
  type PermissionsRead,
  permissionsReadOf,
} from "./acp-permission-scope.policy.ts";
import { warnPerson } from "./acp-person-notice.service.ts";
import {
  appliedReplyOf,
  PERMISSIONS_REFUSAL,
  settingsRefusalOf,
  type Unapplied,
  withoutPermissionsRefusalOf,
} from "./acp-refusal-names.policy.ts";
import { changeEffort } from "./acp-session-change.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { grantPlaces } from "./acp-session-places.service.ts";
import { answerOf, type ChangeAnswer } from "./acp-session-staged-change.service.ts";

/* Desktop's `apply_flag_settings`: its permission scope, the effort, or both in one write. */

type TakenPermissions = Extract<PermissionsRead, { readonly kind: "scope" }>;

/**
 * A permissions write is Desktop's whole scope and replaces the one before (`acp-permission-rules.policy.ts`). The
 * person is told by name of each rule not applied as written, once: Desktop sends the whole scope at every change.
 */
function takePermissions(state: AcpSessionState, { scope, leftOut }: TakenPermissions): void {
  state.permissionScope = scope;
  grantPlaces(state, scope.folders);
  state.launchRules = launchRulesOf(scope);
  state.approvedSessionPlaces.drop();
  const nameOf = ({ kind, text }: LeftOutRule): string => JSON.stringify([kind, text]);
  const told = new Set(state.leftOutRules);
  state.leftOutRules = leftOut.map(nameOf);
  const untold = leftOut.filter((rule) => !told.has(nameOf(rule)));
  if (untold.length > 0) {
    warnPerson(state, leftOutNoticeOf(untold));
  }
}

/** Why a settings write is refused of which nothing is taken. */
function writeRefusalOf(settings: JsonValue | undefined, permissions: PermissionsRead | undefined): string {
  if (permissions?.kind === "refused") {
    return `${PERMISSIONS_REFUSAL} ${permissions.reason}`;
  }
  return settingsRefusalOf(settings);
}

/** The one reply to a write the session took something of. */
function answerWrite(state: AcpSessionState, requestId: string, unapplied: Unapplied): void {
  if (unapplied.permissionsReason === undefined) {
    state.deps.writeLine(controlOk(requestId, appliedReplyOf(unapplied)));
    return;
  }
  state.deps.writeLine(unsupportedReplyOf(requestId, withoutPermissionsRefusalOf(unapplied)));
}

/** A settings write: what the session can take of it is applied, and its one reply names the rest. */
async function handleApplyFlagSettings(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const settings = recordField(request, "settings");
  const { effort, isTaken, notTaken } = flagWriteOf(settings);
  let permissions: PermissionsRead | undefined;
  if (settings?.permissions !== undefined) {
    permissions = permissionsReadOf(settings, state.deps.home);
  }
  if (!isTaken && permissions?.kind !== "scope") {
    state.deps.writeLine(unsupportedReplyOf(requestId, writeRefusalOf(request.settings, permissions)));
    return;
  }
  let unapplied: Unapplied = { keys: notTaken };
  if (permissions?.kind === "scope") {
    takePermissions(state, permissions);
    unapplied = { ...unapplied, permissionKinds: permissions.leftOut.map(({ kind }) => kind) };
  } else {
    unapplied = { ...unapplied, permissionsReason: permissions?.reason };
  }
  const taken = (): void => answerWrite(state, requestId, unapplied);
  // Ultracode alone changes nothing `agy` holds: it has none, and `get_settings` says it cannot run.
  if (effort === undefined) {
    taken();
    return;
  }
  let answer: ChangeAnswer = { ...answerOf(state, requestId), taken };
  if (permissions?.kind === "scope") {
    // An error would say of the permissions, which hold now, that they do not.
    const refused = (reason: string): void => {
      answerWrite(state, requestId, { ...unapplied, effortReason: reason });
      warnPerson(state, `The effort was not changed to ${effort}: ${reason}`);
    };
    answer = { ...answer, refused };
  }
  await changeEffort(state, answer, effort);
}

export { handleApplyFlagSettings };
