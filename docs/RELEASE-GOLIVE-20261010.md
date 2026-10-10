# Go-live release runbook — 2026-10-10

Release line: `release/cloud-golive-20261010`, built on `546d36d`, the commit
production cloud runs. It supersedes `docs/RELEASE-REMEDIATION-20261007.md`
(written against `main`, which cannot be deployed: see "Why not main").

| Instance | Path | Compose project | Port | Domain | Runs today |
|---|---|---|---|---|---|
| cloud | /opt/docurama-cloud | docurama-cloud | 3002 | docurama.eu | `546d36d` |
| enterprise | /opt/docurama-enterprise | docurama-enterprise | 3003 | docurama.stalfe.com | `4b38c91` |

Deploy **only** with `scripts/deploy-over-ssh.sh` from this branch. It pushes
the commit to the server, snapshots and restores the live `db/custom.db`, keeps
a locally modified `docker-compose.yml`, rebuilds and health-gates.

## What ships

| Change | Behavior after deploy |
|---|---|
| Self-scoped signing links | The envelope drawer shows a copy/QR link only on the caller's own pending row. Others get theirs by invitation email (Remind re-sends). |
| Message-ID / Email ID | `Message-ID: <row-id@sender-domain>`, `X-Entity-Ref-ID`, and a visible "Email ID" line in every message. |
| Purpose mailboxes | Optional `SMTP_URL_<CATEGORY>` / `SMTP_FROM_<CATEGORY>`; inactive until set. |
| Signer verification | Per-signer EMAIL (link only, default) / EMAIL_OTP / SMS_OTP / EMAIL_AND_SMS_OTP, a workspace default in Settings → eSignature, and "Continue as …" for matching accounts. |
| Part 11 / re-auth | Workspaces with `requireReauth` or Part 11 mode **now require a code** (or a matching account with 2FA). These settings were stored but never applied. |
| Sealing preferences | Saving them no longer switches Part 11 off or clears the consent text. |
| SMS test | Settings → SMS → Test sends a real SMS for Twilio and Vonage. |
| Compose | Forwards the category SMTP pairs, Turnstile (site key is a **build** arg), `SSO_TXN_SECRET`, `DOCURAMA_DEPLOYMENT_MODE`, `DOCURAMA_PUBLIC_REGISTRATION`. |
| Copy | Status/security addresses that resolve, uptime "target" (as in the terms), Part 11-supporting wording, and no "no transatlantic transfers" absolute. |
| Migration | `20261010_signer_verification`: a new `SignerChallenge` table plus `EsignPreferences.defaultSignerAuth`. Additive only, so the previous image still runs against an upgraded database. |

## 0. Before anything: DNS (independent of the deploy)

Both sending domains publish a malformed SPF record, `v=spf1include:_spf.mail.hostinger.com~all`
(no spaces). Receivers treat that as no SPF, so with `p=quarantine` delivery rests on DKIM alone.
In Cloudflare DNS replace both TXT records (`docurama.eu`, `mail.docurama.eu`) with:

```
v=spf1 include:_spf.mail.hostinger.com ~all
```

Check: the DoH TXT answer shows the spaced record, and a test mail to Gmail shows
`spf=pass dkim=pass dmarc=pass`. Then consider `_dmarc.mail.docurama.eu` → `p=quarantine`,
a CAA record, and MTA-STS / TLS-RPT.

## 1. Pre-deploy checks (read-only, on the server)

```sh
# Each instance must be at a clean migration state. Enterprise must list
# exactly the first four (…20260923_envelope_fields); cloud the first seven.
sqlite3 /opt/docurama-enterprise/db/custom.db "select migration_name, finished_at is not null from _prisma_migrations order by started_at;"
# Enterprise only: drift check. If any of these columns already exist, the
# sealed_evidence migration fails on boot (duplicate column). Stop and resolve
# with `prisma migrate resolve` before deploying.
sqlite3 /opt/docurama-enterprise/db/custom.db "select name from pragma_table_info('Envelope') where name in ('contractText','sealFormat','signedPdfKey');"
```

Enterprise jumps from `4b38c91` to the cloud line. It gains PAdES sealing,
personalization, completion emails and the new fields, and applies 4 migrations.

## 2. Environment

**Cloud (`/opt/docurama-cloud/.env`).** The live compose is unmodified, so the committed passthroughs apply.

- Purpose mailboxes, one category at a time. Use the provider's submission host,
  **not** `mail.docurama.eu` (a Hostinger "connect" alias; port 587 there does not answer):
  `SMTP_URL_SECURITY=smtps://security%40mail.docurama.eu:<pass>@smtp.hostinger.com:465`
  `SMTP_FROM_SECURITY=Docurama Security <security@mail.docurama.eu>`
  Keep each From on the same mailbox as its login (SPF/DKIM alignment).
- Turnstile: `TURNSTILE_SECRET_KEY` and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (the site key
  takes effect only after a rebuild; the deploy rebuilds). The operator enters keys.

**Enterprise.** Its live `docker-compose.yml` is locally modified and kept over the
committed one, so add the new `environment:` lines **by hand**. Invitation-only, two options:

- `DOCURAMA_PUBLIC_REGISTRATION=false`: uninvited signup is refused, and platform admins can
  still create organizations. Recommended unless the instance is single-tenant.
- `DOCURAMA_DEPLOYMENT_MODE=private_cloud`: additionally blocks creating any further
  organization once one exists.

Also forward the `SMTP_URL_*`/`SMTP_FROM_*` pairs if they are used there.

## 3. Deploy (cloud first, then enterprise)

```sh
bash scripts/deploy-over-ssh.sh nexa-vps /opt/docurama-cloud docurama-cloud 3002 release/cloud-golive-20261010
bash scripts/deploy-over-ssh.sh nexa-vps /opt/docurama-enterprise docurama-enterprise 3003 release/cloud-golive-20261010
```

**Rollback.** Redeploy the previous ref (`546d36d` cloud, `4b38c91` enterprise); the additive
migration does not block it. If a migration itself failed, restore the pre-deploy snapshot
that the script printed (`backups/pre-deploy-<ts>.db`) before redeploying.

## 4. Post-deploy verification

1. `curl -fsS https://docurama.eu/api/health` and `https://docurama.stalfe.com/api/health` return `"status":"ok"`.
2. Send a test envelope: the invitation link starts with the canonical origin, and the received
   headers show `Message-ID: <…@docurama.eu>` and an "Email ID" line.
3. Envelope drawer: no copy/QR buttons on other signers' rows.
4. Send an envelope with "Email link + email code": the signer page asks for the code, the code
   mail has no link, and after signing the audit trail reads "via signing link + email code".
5. Enterprise: signup without an invitation is refused.
6. Review (do not blindly delete) queued rows that still carry the old bind-address links,
   then delete them with operator approval:
   `SELECT "id","template","toEmail" FROM "MailOutbox" WHERE "status"='QUEUED' AND ("linkUrl" LIKE '%://0.0.0.0%' OR "bodyText" LIKE '%://0.0.0.0%');`

## Why not main

`main` and the cloud line diverged at `bce1587`. Each side has 13 commits the other lacks, and
both added `MailOutbox.bodyHtml`, so main's migrations would fail on the live cloud database at
boot. Main also lacks PAdES, the Stripe go-live and personalization. Main's consent-freeze,
MFA-proof and artifact-validation hardening (`ffa0001`, `ea93dae`) is a separate port onto this
line. The pre-port work is preserved on `wip/signer-verification` (`0d370f9`).

## Still open (not code in this release)

- **Legal entity.** Now VOIRIA SASU (company in formation), 1 Rue Marguerin, 75014 Paris; Docurama
  is its product brand. Once registered, empty `BRAND_LEGAL_STATUS` (`src/components/brand/logo.tsx`)
  and the French legal page's "en cours d'immatriculation", and enter the real SIREN/VAT/capital in
  Admin → Provisioning (the stored company profile overrides code defaults; update it there too).
  Billing still runs on the STALFE SAS Stripe account (invoices from STALFE SAS), and manual-billing
  instructions name VOIRIA SASU as payee: align both with the entity that actually invoices.
- **Privacy §5** says there are no third-party subprocessors. Cloudflare (TLS proxy), Hostinger
  (VPS, mail relay) and Stripe (billing) are candidates under GDPR Art. 28. Counsel review.
- **Backups.** Enterprise has no scheduled backup. Confirm that cloud's job covers `/app/storage`
  and an off-site copy, then run one restore drill.
- **CI.** Run the Linux Docker CI on this head (GitHub Actions is billing-blocked).
