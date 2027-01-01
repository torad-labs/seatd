/* Which paths a rule's pattern names, once a path is spelled out (`acp-permission-rules.policy.ts`). */

function isInside(path: string, folder: string): boolean {
  return folder === "/" || path === folder || path.startsWith(`${folder}/`);
}

export { isInside };
