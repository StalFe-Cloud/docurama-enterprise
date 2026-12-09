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
 * Needs git history (the production commit) and node_modules/prisma.
 *
 * Run: bun test e2e/upgrade-from-production.test.ts
 */

import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRODUCTION = process.env.UPGRADE_FROM_REF ?? "22feead";
const DIR = mkdtempSync(join(tmpdir(), "upgrade-e2e-"));
const DB_FILE = join(DIR, "live.db");
const url = `file:${DB_FILE.replace(/\\/g, "/")}`;
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** Migrations as git stores them (LF), never the Windows working copy, so
 * checksums match what a Linux build of that commit records. */
function migrationsAt(ref: string, name: string): string {
  const root = join(DIR, name, "prisma");
  mkdirSync(root, { recursive: true });
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", ref, "prisma/sqlite/migrations/"], { encoding: "utf8" })
    .split("\n").filter(Boolean);
  for (const file of files) {
    const target = join(root, file.slice("prisma/sqlite/".length));
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, execFileSync("git", ["show", `${ref}:${file}`]));
  }
  writeFileSync(join(root, "schema.prisma"), 'datasource db {\n  provider = "sqlite"\n  url      = env("DATABASE_URL")\n}\n');
  return join(root, "schema.prisma");
}

function deploy(schema: string): string {
  return execFileSync("node", ["node_modules/prisma/build/index.js", "migrate", "deploy", "--schema", schema],
    { env: { ...process.env, DATABASE_URL: url }, encoding: "utf8", stdio: "pipe" });
}

const columns = (db: Database, table: string) =>
  (db.query(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);

test("production database upgrades without losing live columns or rows", () => {
  deploy(migrationsAt(PRODUCTION, "production"));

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

  const out = deploy(migrationsAt("HEAD", "branch"));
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
  const schema = migrationsAt("HEAD", "drift");
  const shadow = `file:${join(DIR, "shadow.db").replace(/\\/g, "/")}`;
  // --exit-code: 0 = no difference, 2 = difference.
  const diff = execFileSync("node", ["node_modules/prisma/build/index.js", "migrate", "diff",
    "--from-migrations", join(schema, "..", "migrations"), "--to-schema-datamodel", "prisma/schema.prisma",
    "--shadow-database-url", shadow, "--script"], { env: process.env, encoding: "utf8", stdio: "pipe" });
  expect(diff.replace(/--.*$/gm, "").trim()).toBe("");
}, 120_000);
