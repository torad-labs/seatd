/* Claude Code's settings and trust files, as the tests of what hooks a session gets lay them. */

/** A settings file whose SessionStart runs `command`, as the JSON text it is on disk. */
function sessionStart(command: string): string {
  return `{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": ${JSON.stringify(command)}}]}]}}`;
}

/** Marks `project` trusted in the trust store of the user whose folder is `home`. */
async function trustProject(home: string, project: string): Promise<void> {
  await Bun.write(
    `${home}/.claude.json`,
    JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: true } } }),
  );
}

export { sessionStart, trustProject };
