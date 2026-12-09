/// <reference types="bun-types" />

/**
 * Upgrade path from the release running in production (22feead, tag
 * prod/2026-10-10-22feead): build a SQLite database from exactly that
 * release's migrations, store rows in the columns later work must not lose,
 * then apply this branch's migrations the way the container does
 * (`prisma migrate deploy`) and check nothing was dropped or rebuilt.
 *
 * Also checks that this branch's migrations produce exactly the schema in
 * prisma/schema.prisma (no drift between the two).
 *
 * Needs only node_modules/prisma (no git history).
 *
 * Run: bun test e2e/upgrade-from-production.test.ts
 */

import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The migrations applied on production (22feead), with the SHA-256 of each
 * migration.sql as git stores it (LF). Prisma records these checksums on the
 * live databases: a live migration must never change, only new ones follow. */
const PRODUCTION: Record<string, string> = {
  "0_release_baseline": "06b207c9a2b78e529ecb35dca2474974a720681cc75b095fa9d3b15534407b1e",
  "20260920_quality_hardening": "97ed45bad26af5d72442ee4e21ae47aec6b10f82c9b0eb3fe1ce99820517aa2f",
  "20260922_admin_platform_settings": "87572c9e9673b022843f89b23ca2c282c05262e656b16f52927f83f7947baa12",
  "20260923_envelope_fields": "01f36550dab4fd4050421da6127f366fa4f4859c2732f4421147392000a337c5",
  "20260923_sealed_evidence": "59a0bf91bbe19d7af7966ef76631501e98fac343dd023b9f5fbb5cc2272778c4",
  "20260924_signed_pdf_maintenance": "1e70fff00ba6a00869fcc95537870c54bc157a294995f999d80dffe5682f9567",
  "20260925_personalization_notifications": "b114eb18a4255b488c02f47a99ae94d3acc0a913cc238ed20d7f364fd174e932",
  "20261010_signer_verification": "1c7e71e147471fe56e905a61816b7fdc93ae9b6941c8e025263a63e0df5010a6",
};
const SOURCE = "prisma/sqlite/migrations";
const DIR = mkdtempSync(join(tmpdir(), "upgrade-e2e-"));
const DB_FILE = join(DIR, "live.db");
const url = `file:${DB_FILE.replace(/\\/g, "/")}`;
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** Read from the working tree with line endings normalized to LF (what git
 * stores and a Linux build ships), so this runs without git history too. */
function migrationSql(name: string): Buffer {
  return Buffer.from(readFileSync(join(SOURCE, name, "migration.sql"), "utf8").replace(/\r\n/g, "\n"), "utf8");
}

/** A migrations folder holding the given migrations, plus a datasource-only schema. */
function migrationsFolder(names: string[], label: string): string {
  const root = join(DIR, label, "prisma");
  for (const name of names) {
    mkdirSync(join(root, "migrations", name), { recursive: true });
    writeFileSync(join(root, "migrations", name, "migration.sql"), migrationSql(name));
  }
  writeFileSync(join(root, "migrations", "migration_lock.toml"), readFileSync(join(SOURCE, "migration_lock.toml")));
  writeFileSync(join(root, "schema.prisma"), 'datasource db {\n  provider = "sqlite"\n  url      = env("DATABASE_URL")\n}\n');
  return join(root, "schema.prisma");
}

const branchMigrations = () => readdirSync(SOURCE, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

function deploy(schema: string): string {
  return execFileSync("node", ["node_modules/prisma/build/index.js", "migrate", "deploy", "--schema", schema],
    { env: { ...process.env, DATABASE_URL: url }, encoding: "utf8", stdio: "pipe" });
}

const columns = (db: Database, table: string) =>
  (db.query(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);

test("migrations already applied in production are unchanged", () => {
  for (const [name, sha] of Object.entries(PRODUCTION)) {
    expect(`${name} ${createHash("sha256").update(migrationSql(name)).digest("hex")}`).toBe(`${name} ${sha}`);
  }
  const later = branchMigrations().filter((name) => !(name in PRODUCTION));
  expect(later.every((name) => name > "20261010_signer_verification")).toBe(true);
});

test("production database upgrades without losing live columns or rows", () => {
  deploy(migrationsFolder(Object.keys(PRODUCTION), "production"));

  const live = new Database(DB_FILE);
  live.exec(`
    INSERT INTO "Tenant" ("id","name","slug") VALUES ('t1','Live SAS','live-sas');
    INSERT INTO "User" ("id","email","passwordHash","firstName","lastName","totpEnabled","totpSecret")
      VALUES ('u1','owner@live.example','hash','Olive','Owner',1,'JBSWY3DPEHPK3PXP');
    INSERT INTO "Session" ("id","userId","expiresAt") VALUES ('s1','u1','2099-01-01T00:00:00.000Z');
    INSERT INTO "Envelope" ("id","publicCode","title","tenantId","createdById","status","fields")
      VALUES ('e1','DOC-LIVE0001','In flight','t1','u1','SENT','[{"id":"f1","type":"signature"}]');
    INSERT INTO "Recipient" ("id","envelopeId","name","email","accessToken")
      VALUES ('r1','e1','Signer','signer@live.example','tok-live-1');
    INSERT INTO "EsignPreferences" ("id","tenantId","defaultSignerAuth") VALUES ('p1','t1','EMAIL_OTP');
    INSERT INTO "MailOutbox" ("id","toEmail","subject","template","bodyText","bodyHtml")
      VALUES ('m1','signer@live.example','Please sign','SIGN_INVITE','text','<p>html</p>');
  `);
  live.close();

  const out = deploy(migrationsFolder(branchMigrations(), "branch"));
  expect(out).toMatch(/applied|No pending migrations/i);

  const db = new Database(DB_FILE, { readonly: true });
  const applied = db.query(`SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations" ORDER BY migration_name`).all() as
    { migration_name: string; finished_at: string | null; rolled_back_at: string | null }[];
  expect(applied.every((m) => m.finished_at && !m.rolled_back_at)).toBe(true);
  expect(applied.map((m) => m.migration_name)).toContain("20261209_mfa_session_proof");
  expect(applied.map((m) => m.migration_name)).toContain("20261209_consent_snapshot");

  expect(columns(db, "Session")).toContain("mfaVerifiedAt");
  expect(columns(db, "Envelope")).toContain("consentSnapshot");
  expect(db.query(`SELECT "fields", "consentSnapshot" FROM "Envelope" WHERE id='e1'`).get())
    .toEqual({ fields: '[{"id":"f1","type":"signature"}]', consentSnapshot: null });
  expect(db.query(`SELECT "defaultSignerAuth" FROM "EsignPreferences" WHERE id='p1'`).get()).toEqual({ defaultSignerAuth: "EMAIL_OTP" });
  expect(db.query(`SELECT "bodyHtml" FROM "MailOutbox" WHERE id='m1'`).get()).toEqual({ bodyHtml: "<p>html</p>" });
  expect(db.query(`SELECT "totpSecret" FROM "User" WHERE id='u1'`).get()).toEqual({ totpSecret: "JBSWY3DPEHPK3PXP" });
  // Pre-upgrade sessions carry no MFA proof: TOTP users sign in once more.
  expect(db.query(`SELECT "mfaVerifiedAt" FROM "Session" WHERE id='s1'`).get()).toEqual({ mfaVerifiedAt: null });
  db.close();
}, 120_000);

test("branch migrations produce exactly prisma/schema.prisma", () => {
  const schema = migrationsFolder(branchMigrations(), "drift");
  const shadow = `file:${join(DIR, "shadow.db").replace(/\\/g, "/")}`;
  // --exit-code: 0 = no difference, 2 = difference.
  const diff = execFileSync("node", ["node_modules/prisma/build/index.js", "migrate", "diff",
    "--from-migrations", join(schema, "..", "migrations"), "--to-schema-datamodel", "prisma/schema.prisma",
    "--shadow-database-url", shadow, "--script"], { env: process.env, encoding: "utf8", stdio: "pipe" });
  expect(diff.replace(/--.*$/gm, "").trim()).toBe("");
}, 120_000);
