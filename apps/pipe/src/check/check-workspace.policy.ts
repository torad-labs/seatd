/*
 * The mark of an agent check's own working folder. The check writes it in the folder the agent works in, and the
 * `--sync-agy` mirror (`acp/agy-mirror.adapter.ts`) copies no conversation whose workspace holds it, so a check's
 * conversation never joins the person's project list. A file the check controls marks the folder wherever it is,
 * kept under `--keep` or not, and no folder of the person's can be taken for one by its name.
 */

const CHECK_WORKSPACE_MARK = ".seatd-agent-check";
const CHECK_WORKSPACE_MARK_TEXT =
  "This folder is a seatd agent check's own (seatd-pipe --check). seatd-pipe --sync-agy copies no conversation from it.\n";

export { CHECK_WORKSPACE_MARK, CHECK_WORKSPACE_MARK_TEXT };
