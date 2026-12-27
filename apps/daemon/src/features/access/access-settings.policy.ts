import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { RoleName } from "#kernel/principal.ts";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/**
 * The variable the access block reads: the client roles the daemon trusts (docs/architecture.md
 * section 2), none while it is unset. Read at start, so a change takes a restart (docs/agent-integration.md section 1).
 */
export const ACCESS_SETTINGS: { readonly roles: Setting<readonly RoleName[]> } = Object.freeze({
  roles: settingNamed<readonly RoleName[]>(SEATD_VARIABLE.roles, Object.freeze([])),
});
