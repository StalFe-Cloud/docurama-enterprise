/** The seeded e2e database to copy for suites that need fixture rows. run.sh
 * exports DATABASE_URL pointing at it (a seeded copy, or db/custom.db when it
 * reuses a running server); db/custom.db itself is no longer tracked and may
 * hold only an empty schema. */
export function fixtureDbPath(): string {
  const url = process.env.DATABASE_URL ?? "";
  if (url.startsWith("file:")) {
    const file = url.slice("file:".length).split("?")[0];
    // Prisma resolves relative sqlite paths against prisma/, as run.sh's "../db" does.
    return file.startsWith("../") ? file.slice(3) : file.startsWith("./") ? `prisma/${file.slice(2)}` : file;
  }
  return "db/custom.db";
}
