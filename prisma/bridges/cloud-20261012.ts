/// <reference types="bun-types" />

/**
 * One-time history bridge for the docurama.eu database (SQLite only).
 *
 * On 2026-10-12 docurama.eu ran a build from another branch, and its eight
 * migrations were applied on top of this line's history. That database already
 * has the columns this line's 20261209_consent_snapshot and
 * 20261209_mfa_session_proof add, with identical definitions, and it lost
 * EsignPreferences.defaultSignerAuth. Running those two migrations there fails
 * with "duplicate column", so the container would refuse to start.
 *
 * Only when the database's history contains that build's migrations with their
 * exact checksums does this restore defaultSignerAuth if it is missing and
 * record the two migrations as applied (what `prisma migrate resolve --applied`
 * records), after checking the columns are there. Every other database is left
 * untouched. A database with only part of that history stops the start.
 *
 * The entrypoint runs it before `prisma migrate deploy`:
 *   bun prisma/bridges/cloud-20261012.ts prisma/sqlite      (reads DATABASE_URL)
 */

import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** The 2026-10-12 build's migrations, with the checksums recorded on docurama.eu. */
export const CLOUD_20261012: Record<string, string> = {
  "20261004_contract_snapshot": "05bc04fd0056aeb8c1c4508091660e0c8bdb9def106fc4da66b4bda8fa5cd27b",
  "20261004_mfa_session_proof": "fbd4f93c22dd1038ef58db9decb51a19441c9f4d3db3bdba7a9e08413ab54056",
  "20261004_signature_adoption": "7d912965c1926b6aae996aea7303e58b551b3a20cbb744e1d9b7fdd427978346",
  "20261004_signing_email_presentation": "2651a2e41d129b37fed315747c60e7dc495d5a2999a21bed61184d13a44b2ae3",
  "20261004_signing_notifications": "b0cf40ecd12e3083a27f9d4e7121197ee867ddceabe2e297ad7e042feeeea6cf",
  "20261004_version_default": "fa46b48a210994369c8ca76e0e20e180ea2269a9598068887771e1cfa671b725",
  "20261005_consent_terms": "7f5c5d7c9afd5b33d35b05eb71e59cc44c2ee1f68a20e757597ca084912c8d28",
  "20261006_signer_verification": "213d9a1c6945ee5e4755414a51ba0a59eae13030dc9b9f573196854b4dd292ee",
};

/** This line's migrations whose single change that build had already made. */
export const BRIDGED: Record<string, { table: string; column: string; type: string }> = {
  "20261209_consent_snapshot": { table: "Envelope", column: "consentSnapshot", type: "TEXT" },
  "20261209_mfa_session_proof": { table: "Session", column: "mfaVerifiedAt", type: "DATETIME" },
};

type Column = { name: string; type: string; notnull: number };

/** Returns what was done, for the log. Throws when it must not guess. */
export function bridgeCloud20261012(dbFile: string, migrationsDir: string): string {
  if (!existsSync(dbFile)) return "no database yet";
  const db = new Database(dbFile);
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    if (!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'`).get()) {
      return "no migration history";
    }
    const applied = new Map(
      (db.query(`SELECT migration_name AS name, checksum FROM "_prisma_migrations"
                 WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`).all() as { name: string; checksum: string }[])
        .map((row) => [row.name, row.checksum]),
    );
    if (!Object.keys(CLOUD_20261012).some((name) => applied.has(name))) return "not a 2026-10-12 cloud database";
    const mismatched = Object.entries(CLOUD_20261012).filter(([name, checksum]) => applied.get(name) !== checksum);
    if (mismatched.length) {
      throw new Error(`database has only part of the 2026-10-12 cloud history (${mismatched.map(([name]) => name).join(", ")}); refusing to guess`);
    }

    const columns = (table: string) =>
      new Map((db.query(`PRAGMA table_info("${table}")`).all() as Column[]).map((c) => [c.name, c]));
    const done: string[] = [];
    db.transaction(() => {
      if (!columns("EsignPreferences").has("defaultSignerAuth")) {
        db.exec(`ALTER TABLE "EsignPreferences" ADD COLUMN "defaultSignerAuth" TEXT NOT NULL DEFAULT 'EMAIL'`);
        done.push("restored EsignPreferences.defaultSignerAuth");
      }
      for (const [name, { table, column, type }] of Object.entries(BRIDGED)) {
        if (applied.has(name)) continue;
        const existing = columns(table).get(column);
        if (!existing || existing.type.toUpperCase() !== type || existing.notnull) {
          throw new Error(`${name}: expected a nullable ${type} column ${table}.${column}`);
        }
        const checksum = createHash("sha256").update(readFileSync(join(migrationsDir, name, "migration.sql"))).digest("hex");
        const now = Date.now();
        db.query(`INSERT INTO "_prisma_migrations"
                    (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count)
                  VALUES (?, ?, ?, ?, NULL, NULL, ?, 0)`).run(randomUUID(), checksum, now, name, now);
        done.push(`recorded ${name} (column already present)`);
      }
    })();
    return done.length ? done.join("; ") : "already bridged";
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const schemaDir = process.argv[2] ?? "prisma/sqlite";
  const url = process.env.DATABASE_URL ?? "";
  if (!url.startsWith("file:")) {
    console.log("[bridge] skipped: not a SQLite file database");
  } else {
    // Prisma resolves a relative SQLite path against the schema's directory.
    const raw = url.slice("file:".length).split("?")[0];
    const file = isAbsolute(raw) ? raw : resolve(schemaDir, raw);
    try {
      console.log(`[bridge] ${bridgeCloud20261012(file, join(schemaDir, "migrations"))}`);
    } catch (error) {
      console.error(`[bridge] ERROR: ${(error as Error).message}`);
      process.exit(1);
    }
  }
}
