async function peerFolder(): Promise<string> {
  return (await Bun.$`mktemp -d /tmp/acpp.XXXXXX`.quiet().text()).trim();
}

function inboxKeyPath(root: string, pid: number, socketPath: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(socketPath).digest("hex");
  return `${root}/sessions/${pid}.${hash}.key`;
}

export { inboxKeyPath, peerFolder };
