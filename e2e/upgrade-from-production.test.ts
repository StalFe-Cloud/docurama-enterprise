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
 * Also covers docurama.eu, whose database ran a 2026-10-12 build from another
 * branch: e2e/fixtures/cloud-20261012-schema.json holds its exact schema and
 * migration history (no rows), and prisma/bridges/cloud-20261012.ts must carry
 * it onto this line before `migrate deploy`.
 *
 * Needs only node_modules/prisma (no git history).
 *
 * Run: bun test e2e/upgrade-from-production.test.ts
 */

import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIDGED, bridgeCloud20261012, CLOUD_20261012 } from "../prisma/bridges/cloud-20261012";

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

function deploy(schema: string, dbUrl = url): string {
  return execFileSync("node", ["node_modules/prisma/build/index.js", "migrate", "deploy", "--schema", schema],
    { env: { ...process.env, DATABASE_URL: dbUrl }, encoding: "utf8", stdio: "pipe" });
}
const fileUrl = (file: string) => `file:${file.replace(/\\/g, "/")}`;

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

// ── docurama.eu: the database the 2026-10-12 build left behind ─────────────────

const CLOUD = JSON.parse(readFileSync("e2e/fixtures/cloud-20261012-schema.json", "utf8")) as {
  ddl: string[]; migrations: { migration_name: string; checksum: string; applied_steps_count: number }[];
};

/** Exactly docurama.eu's schema and history before the 2026-12-10 hotfix, with synthetic rows. */
function cloudDatabase(file: string): void {
  const db = new Database(file);
  for (const sql of CLOUD.ddl) db.exec(sql);
  const now = Date.now();
  const insert = db.query(`INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count)
                           VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`);
  for (const m of CLOUD.migrations) insert.run(randomUUID(), m.checksum, now, m.migration_name, now, m.applied_steps_count);
  db.exec(`
    INSERT INTO "Tenant" ("id","name","slug") VALUES ('t1','Cloud SAS','cloud-sas');
    INSERT INTO "User" ("id","email","passwordHash","firstName","lastName","totpEnabled","totpSecret")
      VALUES ('u1','owner@cloud.example','hash','Cleo','Owner',1,'JBSWY3DPEHPK3PXP');
    INSERT INTO "Session" ("id","userId","expiresAt","mfaVerifiedAt") VALUES ('s1','u1','2099-01-01T00:00:00.000Z',NULL);
    INSERT INTO "Envelope" ("id","publicCode","title","tenantId","createdById","status","contractSnapshot")
      VALUES ('e1','DOC-CLOUD001','In flight','t1','u1','SENT','{"v":1}');
    INSERT INTO "Recipient" ("id","envelopeId","name","email","accessToken","locale")
      VALUES ('r1','e1','Signer','signer@cloud.example','tok-cloud-1','fr');
    INSERT INTO "EsignPreferences" ("id","tenantId","signatureLevel","consentText","consentVersion")
      VALUES ('p1','t1','advanced','I agree to sign electronically.','v1.0');
    INSERT INTO "MailOutbox" ("id","toEmail","subject","template","bodyText","envelopeId","recipientId")
      VALUES ('m1','signer@cloud.example','Please sign','SIGN_INVITE','text','e1','r1');
    INSERT INTO "RekorWitness" ("id","subject","keyFingerprint","rekorUrl","entryUUID","logIndex","treeSize","integratedTime","statement","statementHash","signature")
      VALUES ('w1','portal-key','fp','https://rekor.sigstore.dev','uuid-1',3820462515,3820462516,'2026-11-12T00:06:56.507Z','{}','h','sig');
  `);
  db.close();
}

const tableColumns = (db: Database) => {
  const tables = (db.query(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_prisma_migrations'`).all() as { name: string }[]).map((t) => t.name);
  return new Map(tables.map((t) => [t, new Map((db.query(`PRAGMA table_info("${t}")`).all() as { name: string; type: string }[]).map((c) => [c.name, c.type.toUpperCase()]))]));
};

test("the cloud fixture carries exactly the history the bridge recognises", () => {
  const recorded = new Map(CLOUD.migrations.map((m) => [m.migration_name, m.checksum]));
  for (const [name, checksum] of Object.entries(CLOUD_20261012)) expect(`${name} ${recorded.get(name)}`).toBe(`${name} ${checksum}`);
  for (const name of Object.keys(BRIDGED)) {
    expect(branchMigrations()).toContain(name);
    expect(recorded.has(name)).toBe(false);
  }
});

test("without the bridge, the cloud database cannot take this line's migrations", () => {
  const file = join(DIR, "cloud-unbridged.db");
  cloudDatabase(file);
  expect(() => deploy(migrationsFolder(branchMigrations(), "cloud-unbridged"), fileUrl(file))).toThrow(/duplicate column/i);
}, 120_000);

test("the cloud database upgrades through the bridge without losing rows", () => {
  const file = join(DIR, "cloud.db");
  cloudDatabase(file);
  const schema = migrationsFolder(branchMigrations(), "cloud");
  const migrations = join(schema, "..", "migrations");

  expect(bridgeCloud20261012(file, migrations)).toBe(
    "restored EsignPreferences.defaultSignerAuth; recorded 20261209_consent_snapshot (column already present); recorded 20261209_mfa_session_proof (column already present)");
  expect(bridgeCloud20261012(file, migrations)).toBe("already bridged");
  expect(deploy(schema, fileUrl(file))).toMatch(/applied|No pending migrations/i);
  expect(bridgeCloud20261012(file, migrations)).toBe("already bridged");

  const db = new Database(file, { readonly: true });
  const applied = db.query(`SELECT migration_name, checksum, finished_at, rolled_back_at FROM "_prisma_migrations"`).all() as
    { migration_name: string; checksum: string; finished_at: number | null; rolled_back_at: number | null }[];
  expect(applied.every((m) => m.finished_at && !m.rolled_back_at)).toBe(true);
  const names = applied.map((m) => m.migration_name);
  for (const name of branchMigrations()) expect(names).toContain(name);
  // Recorded with the checksum Prisma computes, so later deploys see no edit.
  for (const name of Object.keys(BRIDGED)) {
    expect(applied.find((m) => m.migration_name === name)?.checksum).toBe(createHash("sha256").update(migrationSql(name)).digest("hex"));
  }

  expect(db.query(`SELECT "defaultSignerAuth", "signatureLevel", "consentText" FROM "EsignPreferences" WHERE id='p1'`).get())
    .toEqual({ defaultSignerAuth: "EMAIL", signatureLevel: "advanced", consentText: "I agree to sign electronically." });
  expect(db.query(`SELECT "status", "consentSnapshot", "contractSnapshot" FROM "Envelope" WHERE id='e1'`).get())
    .toEqual({ status: "SENT", consentSnapshot: null, contractSnapshot: '{"v":1}' });
  expect(db.query(`SELECT "accessToken", "locale" FROM "Recipient" WHERE id='r1'`).get()).toEqual({ accessToken: "tok-cloud-1", locale: "fr" });
  expect(db.query(`SELECT "envelopeId" FROM "MailOutbox" WHERE id='m1'`).get()).toEqual({ envelopeId: "e1" });
  expect(db.query(`SELECT "totpSecret" FROM "User" WHERE id='u1'`).get()).toEqual({ totpSecret: "JBSWY3DPEHPK3PXP" });
  // The Rekor index past 2^31 survives the BIGINT rebuild.
  expect(db.query(`SELECT "logIndex", "treeSize" FROM "RekorWitness" WHERE id='w1'`).get()).toEqual({ logIndex: 3820462515, treeSize: 3820462516 });

  // Every column a fresh database on this line has, with the same type; the
  // only extras are the 2026-10-12 build's nullable columns, kept with their data.
  const fresh = join(DIR, "fresh.db");
  deploy(migrationsFolder(branchMigrations(), "fresh"), fileUrl(fresh));
  const freshDb = new Database(fresh, { readonly: true });
  const want = tableColumns(freshDb);
  freshDb.close();
  const have = tableColumns(db);
  const extras: string[] = [];
  for (const [table, cols] of want) {
    for (const [col, type] of cols) expect(`${table}.${col} ${have.get(table)?.get(col)}`).toBe(`${table}.${col} ${type}`);
    for (const col of have.get(table)?.keys() ?? []) if (!cols.has(col)) extras.push(`${table}.${col}`);
  }
  expect([...have.keys()].filter((t) => !want.has(t))).toEqual([]);
  expect(extras.sort()).toEqual(["Envelope.contractSnapshot", "Envelope.evidenceSha256", "MailOutbox.envelopeId",
    "MailOutbox.recipientId", "Recipient.locale", "Recipient.signatureData"]);
  db.close();
}, 180_000);

test("the bridge leaves every other database alone and refuses a partial cloud history", () => {
  const migrations = join(DIR, "branch", "prisma", "migrations");
  expect(bridgeCloud20261012(join(DIR, "missing.db"), migrations)).toBe("no database yet");
  expect(bridgeCloud20261012(DB_FILE, migrations)).toBe("not a 2026-10-12 cloud database");

  const partial = join(DIR, "cloud-partial.db");
  cloudDatabase(partial);
  const db = new Database(partial);
  db.exec(`UPDATE "_prisma_migrations" SET checksum = 'edited' WHERE migration_name = '20261005_consent_terms'`);
  db.close();
  const before = readFileSync(partial);
  expect(() => bridgeCloud20261012(partial, migrations)).toThrow(/only part of the 2026-10-12 cloud history/);
  expect(readFileSync(partial).equals(before)).toBe(true);
});

