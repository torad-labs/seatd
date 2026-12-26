function digest(value: unknown): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(value), "hex");
}

export { digest };
