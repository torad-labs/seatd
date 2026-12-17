import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { RoleName } from "#kernel/principal.ts";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/**
 * The variable the access block reads: the client roles the daemon trusts (17-evaluation-layer.md
 * section 2), none while it is unset. Read at start, so a change takes a restart (19-contracts.md section 1).
 */
export const ACCESS_SETTINGS: { readonly roles: Setting<readonly RoleName[]> } = Object.freeze({
  roles: settingNamed<readonly RoleName[]>(SEATD_VARIABLE.roles, Object.freeze([])),
});
