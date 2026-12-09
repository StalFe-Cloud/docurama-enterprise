import { NextRequest } from "next/server";
import { createHash, randomBytes } from "crypto";
import QRCode from "qrcode";
import { db } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { hashPasswordAsync, verifyPasswordAsync, recordAudit } from "@/lib/auth";
import { requestClientIp } from "@/lib/request-metadata";
import { isWorkspaceAdmin, settingsOperationAllowed } from "@/lib/settings-policy";
import { readSmtpSecret, testSmtpConnection, vetSmtpHost } from "@/lib/mail";
import { reminderDecision } from "@/lib/reminders";
import { EDITABLE_EMAILS, EMAIL_DEFAULTS, parseEmailOverrides } from "@/lib/email-templates";
import { jsonError, jsonOk, iso, isos } from "@/lib/serializers";
import { generateTotpSecret, verifyTotp, otpauthUri, generateRecoveryCodes } from "@/lib/totp";
import { issueSigningCertificate, shortThumbprint } from "@/lib/certificates";
import { validateFilenameFormat } from "@/lib/esign";
import { requestTimestamp, type TsaHash } from "@/lib/tsa";
import { describeSealIdentity, openPkcs12 } from "@/lib/seal-identity";
import { KeyVaultError, keyVaultConfigured, sealSecret } from "@/lib/key-vault";
import { verifySendingDomain, checkEmailPosture } from "@/lib/dns-check";
import { providerByKey } from "@/lib/sms-providers";
import { SUPPORTED_SMS_PROVIDERS, sendSmsThroughGateway, smsGatewayReady } from "@/lib/sms";
import { methodNeedsSms, parseSignerAuthMethod } from "@/lib/signing-policy";
import { normalizePhone } from "@/lib/signer-auth";
import { MCP_DEFAULT_TOOLS, mcpToolsCatalogue } from "@/lib/mcp";
import { WEBHOOK_EVENTS } from "@/lib/api-reference";
import { assertSafeWebhookUrl } from "@/lib/webhooks";
import { createInvitation, requestOrigin, slugifyOrg } from "@/lib/onboarding";
import { seatCapacity, apiAccessAllowed } from "@/lib/billing";
import { planDef } from "@/lib/plans";
import { tenantCreationAllowed } from "@/lib/deployment-policy";
import { readTotpSecret, storeTotpSecret } from "@/lib/totp-secret";

/**
 * Workspace Settings API - GET sections and POST operations behind
 * /api/workspace/settings* and the certificate download route.
 *
 * Secrets policy: SMTP passwords, SMS secrets, TOTP secrets and PKCS#12 blobs
 * are persisted but never echoed back - only masked previews / has* flags.
 */

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const mask = (v: string | null | undefined) => (v ? `••••••••${v.slice(-4)}` : null);

const HOSTNAME_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const adminRoles = isWorkspaceAdmin;
function requireSettingsPermission(me: SessionUser, op: string): Response | null {
  return settingsOperationAllowed(me, op) ? null : jsonError("Operation is not permitted", 403);
}

// ── Lazy per-tenant config rows (created with defaults on first read) ────────

async function ensureEsignPrefs(tenantId: string) {
  return db.esignPreferences.upsert({
    where: { tenantId },
    update: {},
    create: { tenantId },
  });
}
async function ensureNotificationSettings(tenantId: string) {
  return db.notificationSettings.upsert({
    where: { tenantId },
    update: {},
    // Alerts a sender wants by default: progress, completion and declines (src/lib/notify.ts).
    create: { tenantId, alertOnSent: false, alertOnViewed: false, alertOnDeclined: true },
  });
}
async function ensureSmsGateway(tenantId: string) {
  return db.smsGateway.upsert({
    where: { tenantId },
    update: {},
    create: { tenantId },
  });
}
async function ensureMcpConfig(tenantId: string) {
  return db.mcpConfig.upsert({
    where: { tenantId },
    update: {},
    create: { tenantId, allowedTools: MCP_DEFAULT_TOOLS },
  });
}

// ── GET sections ─────────────────────────────────────────────────────────────

export async function getSettingsSection(
  section: string,
  me: SessionUser,
): Promise<Response> {
  const tenantId = me.tenantId!;
  const user = await db.user.findUnique({ where: { id: me.id } });
  if (!user) return jsonError("Account not found", 404);

  switch (section) {
    case "settings": {
      const tenant = await db.tenant.findUnique({
        where: { id: tenantId },
        include: { members: { include: { user: true, team: true } }, subscriptions: { take: 1 }, teams: { orderBy: { name: "asc" }, include: { members: { select: { id: true } } } } },
      });
      const [keys, signatures, invitations, capacity] = await Promise.all([
        db.apiKey.findMany({ where: { tenantId }, orderBy: { createdAt: "desc" } }),
        db.userSignature.findMany({ where: { userId: me.id }, orderBy: { createdAt: "desc" } }),
        db.invitation.findMany({ where: { tenantId, status: "PENDING" }, orderBy: { createdAt: "desc" } }),
        seatCapacity(tenantId),
      ]);
      const plan = await db.plan.findUnique({ where: { code: tenant!.planCode } });
      return jsonOk({
        profile: {
          firstName: user.firstName, lastName: user.lastName, email: user.email,
          // Truthful own-state: seeded demo flags without a real secret don't count.
          totpEnabled: user.totpEnabled && Boolean(user.totpSecret),
          signatureName: user.signatureName ?? `${user.firstName} ${user.lastName}`,
          signatureStyle: user.signatureStyle ?? "signature-font-caveat",
          passwordChangedAt: user.passwordChangedAt?.toISOString() ?? null,
        },
        org: {
          name: tenant!.name, slug: tenant!.slug, planCode: tenant!.planCode,
          billingEmail: tenant!.billingEmail, createdAt: tenant!.createdAt.toISOString(),
          storageUsedMb: tenant!.storageUsedMb,
        },
        orgs: me.orgs,
        activeTenantId: me.tenantId,
        plan: plan ? iso(plan) : null,
        subscription: tenant!.subscriptions[0] ? iso(tenant!.subscriptions[0]) : null,
        signatures: signatures.map((s) => ({
          id: s.id, kind: s.kind, method: s.method, value: s.value, font: s.font,
          isDefault: s.isDefault, createdAt: s.createdAt.toISOString(),
        })),
        apiKeys: isos(keys).map((k) => ({ ...k, secretHash: undefined })),
        invitations: invitations.map((i) => ({
          id: i.id, email: i.email, role: i.role, invitedBy: i.invitedBy,
          createdAt: i.createdAt.toISOString(), expiresAt: i.expiresAt.toISOString(),
        })),
        members: tenant!.members.map((m) => ({
          id: m.id, role: m.role, name: `${m.user.firstName} ${m.user.lastName}`,
          email: m.user.email, status: m.user.status, totpEnabled: m.user.totpEnabled,
          lastActiveAt: m.user.lastActiveAt?.toISOString() ?? null,
          teamId: m.teamId, teamName: m.team?.name ?? null,
        })),
        // Seat occupancy incl. pending invitations (cycle 10) — drives the
        // "invite your team to the remaining seats" guidance.
        seats: {
          used: capacity.used, limit: capacity.seatLimit, remaining: capacity.remaining,
          members: capacity.members, pendingInvites: capacity.pendingInvites, planName: planDef(capacity.planCode).name,
        },
        teams: tenant!.teams.map((t) => ({ id: t.id, name: t.name, memberCount: t.members.length })),
        isAdmin: adminRoles(me),
      });
    }

    case "settings-account": {
      const now = new Date();
      const [sessions, secEvents, auditTrail, tenant, domains, prefs] = await Promise.all([
        db.session.findMany({
          where: { userId: me.id, revokedAt: null, expiresAt: { gt: now } },
          orderBy: { lastSeenAt: "desc" }, take: 20,
        }),
        db.securityEvent.findMany({
          where: { OR: [{ actorUserId: me.id }, { subjectUserId: me.id }] },
          orderBy: { at: "desc" }, take: 10,
        }),
        db.auditEvent.findMany({
          where: { OR: [{ actorUserId: me.id }, { subjectUserId: me.id }] },
          orderBy: { at: "desc" }, take: 8,
        }),
        db.tenant.findUnique({ where: { id: tenantId } }),
        db.domain.findMany({ where: { tenantId, purpose: "SENDING" }, orderBy: { requestedAt: "desc" } }),
        ensureEsignPrefs(tenantId),
      ]);
      return jsonOk({
        sessions: sessions.map((s) => ({
          id: s.id,
          ip: s.ip,
          userAgent: s.userAgent,
          createdAt: s.createdAt.toISOString(),
          lastSeenAt: s.lastSeenAt.toISOString(),
          expiresAt: s.expiresAt.toISOString(),
          current: s.id === me.sessionId,
        })),
        securityEvents: isos(secEvents),
        auditTrail: isos(auditTrail),
        enforceTwoFactor: tenant!.enforceTwoFactor,
        domains: domains.map((d) => ({
          id: d.id, domain: d.domain, status: d.status, token: d.token, method: d.method,
          verifiedAt: d.verifiedAt?.toISOString() ?? null,
          lastCheckedAt: d.lastCheckedAt?.toISOString() ?? null,
          lastCheckNote: d.lastCheckNote,
        })),
        part11: {
          part11Mode: prefs.part11Mode,
          requireReauth: prefs.requireReauth,
          signatureLevel: prefs.signatureLevel,
          consentVersion: prefs.consentVersion,
        },
        isAdmin: adminRoles(me),
      });
    }

    case "settings-esign": {
      const [certs, tsa, prefs] = await Promise.all([
        db.signingCertificate.findMany({ where: { tenantId }, orderBy: { createdAt: "desc" } }),
        db.tsaConfig.upsert({ where: { tenantId }, update: {}, create: { tenantId } }),
        ensureEsignPrefs(tenantId),
      ]);
      const now = Date.now();
      return jsonOk({
        certificates: certs.map((c) => ({
          id: c.id,
          commonName: c.commonName, organization: c.organization, email: c.email,
          serialNumber: c.serialNumber, thumbprint: c.thumbprint, shortThumbprint: shortThumbprint(c.thumbprint),
          issuer: c.issuer, keyAlgorithm: c.keyAlgorithm, signatureAlgorithm: c.signatureAlgorithm,
          notBefore: c.notBefore.toISOString(), notAfter: c.notAfter.toISOString(),
          status: c.notAfter.getTime() < now && c.status === "ACTIVE" ? "EXPIRED" : c.status,
          purpose: c.purpose, validityDays: c.validityDays,
          revokedAt: c.revokedAt?.toISOString() ?? null,
          createdAt: c.createdAt.toISOString(),
          createdBy: c.userId === me.id ? "you" : "workspace",
          hasBundle: Boolean(c.pkcs12Base64),
          origin: c.origin,
          serverKey: Boolean(c.privateKeyEnc),
        })),
        sealIdentity: await describeSealIdentity(tenantId),
        keyVault: keyVaultConfigured(),
        tsa: {
          url: tsa.url, hashAlgorithm: tsa.hashAlgorithm, authType: tsa.authType,
          username: tsa.username, enabled: tsa.enabled,
          lastTestAt: tsa.lastTestAt?.toISOString() ?? null,
          lastTestStatus: tsa.lastTestStatus, lastTestLatencyMs: tsa.lastTestLatencyMs,
        },
        prefs: {
          allowMultipleSignatures: prefs.allowMultipleSignatures,
          flattenFormFields: prefs.flattenFormFields,
          filenameFormat: prefs.filenameFormat,
          sealOnCompletion: prefs.sealOnCompletion,
          requireReauth: prefs.requireReauth,
          signatureLevel: prefs.signatureLevel,
          part11Mode: prefs.part11Mode,
          defaultSignerAuth: prefs.defaultSignerAuth,
          consentText: prefs.consentText,
          consentVersion: prefs.consentVersion,
        },
      });
    }

    case "settings-notifications": {
      const n = await ensureNotificationSettings(tenantId);
      return jsonOk({
        settings: {
          smtpOverrideActive: Boolean(n.smtpHost) && n.smtpLastTestStatus === "OK",
          transportSource: n.smtpHost && n.smtpLastTestStatus === "OK" ? "WORKSPACE_SMTP" : "PLATFORM",
          smtpHost: n.smtpHost, smtpPort: n.smtpPort, smtpUser: n.smtpUser,
          smtpPasswordMasked: n.smtpPassword ? "••••••••" : null, smtpHasPassword: Boolean(n.smtpPassword),
          smtpFrom: n.smtpFrom, smtpSecure: n.smtpSecure,
          smtpLastTestAt: n.smtpLastTestAt?.toISOString() ?? null,
          smtpLastTestStatus: n.smtpLastTestStatus,
          alertOnSent: n.alertOnSent, alertOnViewed: n.alertOnViewed, alertOnSigned: n.alertOnSigned,
          alertOnCompleted: n.alertOnCompleted, alertOnDeclined: n.alertOnDeclined,
          dailyDigest: n.dailyDigest, digestTime: n.digestTime,
          reminderMode: n.reminderMode, reminderIntervalDays: n.reminderIntervalDays,
          reminderMaxCount: n.reminderMaxCount,
          quietHoursStart: n.quietHoursStart, quietHoursEnd: n.quietHoursEnd,
          skipWeekends: n.skipWeekends,
          escalateToSms: n.escalateToSms, escalateAfterDays: n.escalateAfterDays,
          reminderJobLastRunAt: n.reminderJobLastRunAt?.toISOString() ?? null,
        },
      });
    }

    case "settings-personalization": {
      const [p, tenant] = await Promise.all([
        db.personalization.findUnique({ where: { tenantId } }),
        db.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
      ]);
      return jsonOk({
        workspaceName: tenant?.name ?? "",
        logoUrl: p?.logoSha256 ? `/api/branding/logo/${p.logoSha256}` : null,
        emailTemplates: parseEmailOverrides(p?.emailTemplates),
        emailDefaults: Object.fromEntries(EDITABLE_EMAILS.map((k) => [k, { subject: EMAIL_DEFAULTS[k].subject, body: EMAIL_DEFAULTS[k].body }])),
        completedMessage: p?.completedMessage ?? "",
        redirectUrl: p?.redirectUrl ?? "",
        redirectLabel: p?.redirectLabel ?? "",
        confetti: p?.confetti ?? false,
      });
    }

    case "settings-sms": {
      const g = await ensureSmsGateway(tenantId);
      return jsonOk({
        gateway: {
          provider: g.provider,
          apiKeyMasked: mask(g.apiKey), hasApiKey: Boolean(g.apiKey),
          apiSecretMasked: mask(g.apiSecret), hasApiSecret: Boolean(g.apiSecret),
          senderId: g.senderId, lowCostMode: g.lowCostMode,
          whatsappEnabled: g.whatsappEnabled, whatsappProvider: g.whatsappProvider,
          whatsappApiKeyMasked: mask(g.whatsappApiKey), hasWhatsappApiKey: Boolean(g.whatsappApiKey),
          status: g.status,
          lastTestAt: g.lastTestAt?.toISOString() ?? null,
          lastTestStatus: g.lastTestStatus, lastTestTo: g.lastTestTo,
        },
      });
    }

    case "settings-webhooks": {
      // Endpoint registry + recent deliveries. The signing secret is never
      // included — it is shown exactly once at creation time.
      const [endpoints, deliveries] = await Promise.all([
        db.webhookEndpoint.findMany({ where: { tenantId }, orderBy: { createdAt: "desc" } }),
        db.webhookDelivery.findMany({
          where: { endpoint: { tenantId } },
          orderBy: { at: "desc" },
          take: 20,
          include: { endpoint: { select: { url: true } } },
        }),
      ]);
      return jsonOk({
        endpoints: endpoints.map((e) => ({
          id: e.id, url: e.url, events: e.events, status: e.status,
          secretMasked: e.secretMasked, successRate: e.successRate,
          lastDeliveryAt: e.lastDeliveryAt?.toISOString() ?? null,
          createdAt: e.createdAt.toISOString(),
        })),
        deliveries: deliveries.map((d) => ({
          id: d.id, event: d.event, statusCode: d.statusCode,
          success: d.success, attempts: d.attempts,
          at: d.at.toISOString(), url: d.endpoint.url,
        })),
        catalogue: WEBHOOK_EVENTS,
      });
    }

    case "settings-mcp": {
      const m = await ensureMcpConfig(tenantId);
      return jsonOk({
        config: {
          enabled: m.enabled, transport: m.transport,
          allowedTools: m.allowedTools.split(",").filter(Boolean),
          rateLimitPerMin: m.rateLimitPerMin,
          updatedAt: m.updatedAt.toISOString(),
        },
        tools: mcpToolsCatalogue(),
        defaultTools: MCP_DEFAULT_TOOLS.split(","),
      });
    }

    default:
      return jsonError(`Unknown section: ${section}`, 404);
  }
}

// ── POST operations ──────────────────────────────────────────────────────────

export async function postSettingsOp(
  me: SessionUser,
  body: { op?: string; id?: string; data?: Record<string, unknown> },
  req: NextRequest,
): Promise<Response> {
  const op = body.op ?? "";
  const id = body.id ?? "";
  const data = body.data ?? {};
  const actor = `${me.firstName} ${me.lastName}`;
  const ip = requestClientIp(req);
  const audit = (input: Parameters<typeof recordAudit>[0]) => recordAudit({
    ...input, actorUserId: me.id, tenantId: input.tenantId ?? me.tenantId, ip,
  });
  const denied = requireSettingsPermission(me, op);
  if (denied) return denied;
  const tenantId = me.tenantId!;
  const user = await db.user.findUnique({ where: { id: me.id } });
  if (!user) return jsonError("Account not found", 404);

  // ── Profile & signatures ──
  if (op === "save-profile") {
    const firstName = String(data.firstName ?? "").trim();
    const lastName = String(data.lastName ?? "").trim();
    if (!firstName || !lastName) return jsonError("First and last name are required");
    await db.user.update({ where: { id: me.id }, data: { firstName, lastName } });
    return jsonOk({ ok: true, message: "Profile updated" });
  }

  if (op === "save-signature") {
    const signatureName = String(data.signatureName ?? "").trim();
    if (!signatureName) return jsonError("Signature name is required");
    await db.user.update({
      where: { id: me.id },
      data: { signatureName, signatureStyle: String(data.signatureStyle ?? "signature-font-caveat") },
    });
    return jsonOk({ ok: true, message: "Signature saved - future signatures will use this exact stamp" });
  }

  if (op === "signature.add") {
    const kind = data.kind === "initial" ? "initial" : "signature";
    const method = ["draw", "type", "upload"].includes(String(data.method)) ? String(data.method) : "draw";
    const value = String(data.value ?? "");
    if (!value || value.length > 400_000) return jsonError("Signature data is missing or too large (max ~300 KB)");
    if (method === "type" && value.trim().length > 60) return jsonError("Typed signature must be under 60 characters");
    // Only one default per kind - unset others when this one becomes default.
    const isDefault = data.isDefault === true;
    if (isDefault) {
      await db.userSignature.updateMany({ where: { userId: me.id, kind }, data: { isDefault: false } });
    }
    const existing = await db.userSignature.count({ where: { userId: me.id, kind } });
    if (existing >= 6) return jsonError("You can save up to 6 signatures and 6 sets of initials");
    const sig = await db.userSignature.create({
      data: { userId: me.id, kind, method, value, font: data.font ? String(data.font) : null, isDefault: isDefault || existing === 0 },
    });
    return jsonOk({ ok: true, message: `${kind === "initial" ? "Initials" : "Signature"} saved`, id: sig.id });
  }

  if (op === "signature.delete") {
    const sig = await db.userSignature.findFirst({ where: { id, userId: me.id } });
    if (!sig) return jsonError("Saved signature not found", 404);
    await db.userSignature.delete({ where: { id } });
    return jsonOk({ ok: true, message: "Removed" });
  }

  if (op === "signature.default") {
    const sig = await db.userSignature.findFirst({ where: { id, userId: me.id } });
    if (!sig) return jsonError("Saved signature not found", 404);
    await db.userSignature.updateMany({ where: { userId: me.id, kind: sig.kind }, data: { isDefault: false } });
    await db.userSignature.update({ where: { id }, data: { isDefault: true } });
    return jsonOk({ ok: true, message: "Default signature updated" });
  }

  // ── Organizations & multiple companies ──
  if (op === "save-org") {
    if (!adminRoles(me)) return jsonError("Workspace administrator access required", 403);
    const name = String(data.name ?? "").trim();
    const billingEmail = String(data.billingEmail ?? "").trim();
    if (!name) return jsonError("Organisation name is required");
    await db.tenant.update({ where: { id: tenantId }, data: { name, billingEmail: billingEmail || null } });
    return jsonOk({ ok: true, message: "Organisation updated" });
  }

  if (op === "org.switch") {
    const targetId = String(data.tenantId ?? "");
    const membership = await db.member.findFirst({ where: { userId: me.id, tenantId: targetId, status: "ACTIVE", tenant: { status: { not: "SUSPENDED" } } } });
    if (!membership) return jsonError("You are not a member of that organization", 403);
    await db.user.update({ where: { id: me.id }, data: { activeTenantId: targetId } });
    const tenant = await db.tenant.findUnique({ where: { id: targetId } });
    await audit({
      actor, actorRole: me.role, action: "workspace.switched", resource: `tenant:${tenant?.slug ?? targetId}`,
      tenantId: targetId, tenantName: tenant?.name, detail: `Active organization switched to ${tenant?.name ?? targetId}`,
    });
    return jsonOk({ ok: true, message: `Switched to ${tenant?.name ?? "workspace"}` });
  }

  if (op === "org.create") {
    const name = String(data.name ?? "").trim();
    if (name.length < 2) return jsonError("Organization name is required");
    // slugifyOrg (src/lib/onboarding.ts) already does this and is now shared
    // with the enterprise lead conversion, so both paths mint slugs the same way.
    const slug = slugifyOrg(name);
    const tenant = await db.$transaction(async (tx) => {
      if (!tenantCreationAllowed(me.role, await tx.tenant.count())) return null;
      const created = await tx.tenant.create({
        data: { name, slug, planCode: "SOLO", status: "TRIAL", trialEndsAt: new Date(Date.now() + 14 * 86400_000) },
      });
      await tx.member.create({ data: { userId: me.id, tenantId: created.id, role: "OWNER", status: "ACTIVE" } });
      await tx.user.update({ where: { id: me.id }, data: { activeTenantId: created.id } });
      return created;
    });
    if (!tenant) return jsonError("Organization creation is disabled for this installation", 403);
    await audit({
      actor, actorRole: me.role, action: "organization.created", resource: `tenant:${slug}`,
      tenantName: name, detail: "New organization created from Settings → Account",
    });
    return jsonOk({ ok: true, message: `Organization “${name}” created - you are the owner. 14-day Solo trial started; upgrade anytime in Settings → Billing.` });
  }

  // ── Access security ──
  if (op === "password.change") {
    const current = String(data.current ?? "");
    const next = String(data.next ?? "");
    if (!(await verifyPasswordAsync(current, user.passwordHash))) {
      await db.securityEvent.create({
        data: { type: "PASSWORD_CHANGE_FAILED", severity: "MEDIUM", actor: me.email, ip, actorUserId: me.id, subjectUserId: me.id, tenantId, blocked: true, detail: "Current password did not match" },
      });
      return jsonError("Current password is incorrect", 401);
    }
    if (next.length < 8) return jsonError("New password must be at least 8 characters");
    if (next === current) return jsonError("New password must be different from the current one");
    await db.user.update({
      where: { id: me.id },
      data: { passwordHash: await hashPasswordAsync(next), passwordChangedAt: new Date() },
    });
    // Revoke every other session - standard post-credential-change hygiene.
    const others = await db.session.findMany({ where: { userId: me.id, revokedAt: null, NOT: { id: me.sessionId ?? "" } } });
    await db.session.updateMany({
      where: { id: { in: others.map((s) => s.id) } },
      data: { revokedAt: new Date() },
    });
    await db.securityEvent.create({
      data: { type: "PASSWORD_CHANGED", severity: "INFO", actor: me.email, ip, actorUserId: me.id, subjectUserId: me.id, tenantId, blocked: false, detail: `${others.length} other session(s) revoked` },
    });
    await audit({ actor, actorRole: me.role, action: "password.changed", resource: `user:${me.email}`, severity: "WARNING", tenantName: me.tenantName });
    return jsonOk({ ok: true, message: `Password changed - ${others.length} other session${others.length === 1 ? "" : "s"} signed out` });
  }

  if (op === "session.revoke") {
    const session = await db.session.findFirst({ where: { id, userId: me.id } });
    if (!session) return jsonError("Session not found", 404);
    if (session.id === me.sessionId) return jsonError("Use Sign out to end the current session");
    await db.session.update({ where: { id }, data: { revokedAt: new Date() } });
    return jsonOk({ ok: true, message: "Session revoked" });
  }

  if (op === "session.revoke-others") {
    const result = await db.session.updateMany({
      where: { userId: me.id, revokedAt: null, NOT: { id: me.sessionId ?? "" } },
      data: { revokedAt: new Date() },
    });
    return jsonOk({ ok: true, message: `${result.count} other session${result.count === 1 ? "" : "s"} signed out` });
  }

  // ── Two-factor authentication (TOTP) ──
  if (op === "2fa.start") {
    if (user.totpEnabled && user.totpSecret) return jsonError("Two-factor authentication is already enabled");
    const secret = generateTotpSecret();
    await db.user.update({ where: { id: me.id }, data: { totpPendingSecret: storeTotpSecret(secret) } });
    const uri = otpauthUri(secret, user.email);
    const qrSvg = await QRCode.toString(uri, { type: "svg", margin: 1, width: 200, color: { dark: "#0a1530", light: "#ffffff" } });
    return jsonOk({ ok: true, secret, uri, qrSvg });
  }

  if (op === "2fa.enable") {
    const pending = user.totpPendingSecret;
    if (!pending) return jsonError("Start the enrolment first (no pending secret)");
    const code = String(data.code ?? "");
    if (!verifyTotp(readTotpSecret(pending) ?? "", code)) {
      return jsonError("That code is not valid yet - make sure your authenticator app added the account and check its clock", 401);
    }
    const { codes, hashes } = generateRecoveryCodes();
    const enabled = await db.$transaction(async (tx) => {
      const result = await tx.user.updateMany({
        where: { id: me.id, totpPendingSecret: pending },
        data: { totpSecret: pending, totpPendingSecret: null, totpEnabled: true, totpRecoveryCodes: JSON.stringify(hashes) },
      });
      if (result.count !== 1) return false;
      await tx.session.updateMany({ where: { userId: me.id, revokedAt: null, NOT: { id: me.sessionId ?? "" } }, data: { revokedAt: new Date() } });
      if (me.sessionId) await tx.session.updateMany({ where: { id: me.sessionId, userId: me.id, revokedAt: null }, data: { mfaVerifiedAt: new Date() } });
      return true;
    });
    if (!enabled) return jsonError("Enrollment changed; start again", 409);
    await db.securityEvent.create({
      data: { type: "2FA_ENABLED", severity: "INFO", actor: me.email, ip, actorUserId: me.id, subjectUserId: me.id, tenantId, blocked: false, detail: "TOTP enrolled from Settings → Profile" },
    });
    await audit({ actor, actorRole: me.role, action: "2fa.enabled", resource: `user:${me.email}`, severity: "WARNING", tenantName: me.tenantName });
    // Shown exactly once - only the hashes are stored.
    return jsonOk({ ok: true, message: "Two-factor authentication enabled", recoveryCodes: codes });
  }

  if (op === "2fa.disable") {
    const enforced = await db.member.findFirst({
      where: { userId: me.id, status: "ACTIVE", tenant: { enforceTwoFactor: true, status: { not: "SUSPENDED" } } },
    });
    if (enforced) return jsonError("Your workspace requires two-factor authentication; it cannot be disabled", 403);
    if (!user.totpEnabled) return jsonError("Two-factor authentication is not enabled");
    if (!(await verifyPasswordAsync(String(data.password ?? ""), user.passwordHash))) {
      return jsonError("Password is incorrect", 401);
    }
    if (!verifyTotp(readTotpSecret(user.totpSecret) ?? "", String(data.code ?? ""))) {
      return jsonError("Invalid verification code", 401);
    }
    await db.user.update({
      where: { id: me.id },
      data: { totpEnabled: false, totpSecret: null, totpRecoveryCodes: null, totpPendingSecret: null },
    });
    await audit({ actor, actorRole: me.role, action: "2fa.disabled", resource: `user:${me.email}`, severity: "WARNING", tenantName: me.tenantName });
    return jsonOk({ ok: true, message: "Two-factor authentication disabled" });
  }

  if (op === "enforce-2fa") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can change the 2FA policy", 403);
    const enabled = data.enabled === true;
    await db.tenant.update({ where: { id: tenantId }, data: { enforceTwoFactor: enabled } });
    await audit({
      actor, actorRole: me.role, action: "policy.two_factor", resource: `tenant:${me.tenantSlug}`,
      severity: "WARNING", tenantName: me.tenantName,
      detail: `2FA enforcement ${enabled ? "required for all members" : "optional"}`,
    });
    return jsonOk({ ok: true, message: enabled ? "Members must now enrol two-factor authentication at next sign-in" : "Two-factor authentication is optional again" });
  }

  // ── Enterprise DNS domain verification & authentication ──
  if (op === "domain.add") {
    const domain = String(data.domain ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!HOSTNAME_RE.test(domain)) return jsonError("Enter a valid domain, e.g. mail.yourcompany.com");
    const existing = await db.domain.findFirst({ where: { tenantId, domain, purpose: "SENDING" } });
    if (existing) return jsonError("This domain has already been added");
    const token = randomBytes(16).toString("hex");
    const row = await db.domain.create({
      data: { tenantId, domain, purpose: "SENDING", token, status: "PENDING", method: "TXT" },
    });
    return jsonOk({ ok: true, message: `Domain ${domain} added - publish the TXT record below, then verify`, id: row.id, token });
  }

  // Email deliverability posture (SPF / DMARC / best-effort DKIM) for a
  // sending domain — read-only DNS queries, distinct from ownership
  // verification (domain.verify proves control; posture shows whether mail
  // from the domain will authenticate).
  if (op === "domain.posture") {
    const d = await db.domain.findFirst({ where: { id, tenantId, purpose: "SENDING" } });
    if (!d) return jsonError("Domain not found", 404);
    const posture = await checkEmailPosture(d.domain);
    const summary =
      `SPF ${posture.spf.found ? `present (${posture.spf.policy})` : "absent"} · ` +
      `DMARC ${posture.dmarc.found ? `present (p=${posture.dmarc.policy ?? "none"})` : "absent"}`;
    return jsonOk({ ok: true, message: `Email posture for ${d.domain}: ${summary}`, posture });
  }

  if (op === "domain.verify") {
    const d = await db.domain.findFirst({ where: { id, tenantId, purpose: "SENDING" } });
    if (!d) return jsonError("Domain not found", 404);
    const result = await verifySendingDomain(d.domain, d.token);
    await db.domain.update({
      where: { id },
      data: {
        status: result.verified ? "VERIFIED" : d.status === "VERIFIED" ? "VERIFIED" : "PENDING",
        lastCheckedAt: new Date(),
        lastCheckNote: result.note,
        verifiedAt: result.verified ? new Date() : d.verifiedAt,
      },
    });
    if (result.verified) {
      await audit({
        actor, actorRole: me.role, action: "domain.verified", resource: `domain:${d.domain}`,
        severity: "WARNING", tenantName: me.tenantName, detail: "Sending domain authenticated via DNS TXT",
      });
    }
    return jsonOk({ ok: result.verified, message: result.note, records: result.records });
  }

  if (op === "domain.delete") {
    const d = await db.domain.findFirst({ where: { id, tenantId, purpose: "SENDING" } });
    if (!d) return jsonError("Domain not found", 404);
    await db.domain.delete({ where: { id } });
    return jsonOk({ ok: true, message: `Domain ${d.domain} removed` });
  }

  // ── Users & roles ──
  if (op === "member.role") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can change roles", 403);
    const role = String(data.role ?? "");
    if (!["ADMIN", "MEMBER"].includes(role)) return jsonError("Role must be ADMIN or MEMBER");
    const m = await db.member.findFirst({ where: { id, tenantId } });
    if (!m) return jsonError("Member not found", 404);
    if (m.role === "OWNER") return jsonError("The workspace owner's role cannot be changed");
    await db.member.update({ where: { id }, data: { role } });
    await audit({
      actor, actorRole: me.role, action: "member.role_changed", resource: `member:${id}`,
      tenantName: me.tenantName, detail: `Role set to ${role}`,
    });
    return jsonOk({ ok: true, message: `Role updated to ${role === "ADMIN" ? "workspace admin" : "member"}` });
  }

  if (op === "invite-member") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can invite members", 403);
    const email = String(data.email ?? "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return jsonError("A valid email is required");
    const exists = await db.user.findUnique({ where: { email } });
    if (exists) {
      const already = await db.member.findFirst({ where: { userId: exists.id, tenantId } });
      if (already) return jsonError("This person is already a member of the workspace");
    }
    // Seat capacity: pending invitations hold a seat until accepted/revoked.
    const cap = await seatCapacity(tenantId);
    if (cap.remaining <= 0) {
      return jsonError(
        `All ${cap.seatLimit} seats on the ${planDef(cap.planCode).name} plan are in use ` +
          `(${cap.members} member${cap.members === 1 ? "" : "s"} + ${cap.pendingInvites} pending invitation${cap.pendingInvites === 1 ? "" : "s"}). ` +
          "Revoke an unused invitation or upgrade the plan to invite more.",
        403,
      );
    }
    // Real invitations: a tokenized link is emailed (queued in the outbox);
    // the invited person creates their own password at /invite/<token> - the
    // workspace never fabricates accounts or credentials on their behalf.
    const role = ["ADMIN", "MEMBER"].includes(String(data.role)) ? String(data.role) : "MEMBER";
    const invitation = await createInvitation({
      tenantId, email, role,
      invitedBy: `${user.firstName} ${user.lastName}`, invitedById: me.id,
      origin: requestOrigin(req),
    });
    if (!invitation) return jsonError("No available seats remain in this workspace", 403);
    await audit({
      actor: `${me.firstName} ${me.lastName}`, actorRole: me.role,
      action: "invite.sent", resource: `invite:${email}`, tenantName: me.tenantName,
      detail: `Invitation queued for ${email} (${role})`,
    });
    return jsonOk({ ok: true, message: `Invitation sent to ${email} - they create their own password from the link` });
  }

  if (op === "invite-revoke") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can revoke invitations", 403);
    const inv = await db.invitation.findFirst({ where: { id, tenantId, status: "PENDING" } });
    if (!inv) return jsonError("Invitation not found", 404);
    await db.invitation.update({ where: { id: inv.id }, data: { status: "REVOKED" } });
    await audit({
      actor: `${me.firstName} ${me.lastName}`, actorRole: me.role,
      action: "invite.revoked", resource: `invite:${inv.email}`, tenantName: me.tenantName,
    });
    return jsonOk({ ok: true, message: `Invitation for ${inv.email} revoked` });
  }

  if (op === "remove-member") {
    const m = await db.member.findFirst({ where: { id, tenantId } });
    if (!m) return jsonError("Member not found", 404);
    if (m.role === "OWNER") return jsonError("The workspace owner cannot be removed");
    await db.member.delete({ where: { id } });
    return jsonOk({ ok: true, message: "Member removed from workspace" });
  }

  // ── Small team groups (cycle 10) ──
  // Organisational grouping of members inside a company workspace ("Sales",
  // "HR", "Legal"). Purely additive: workspace visibility is unchanged.
  if (op === "team.create") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can create teams", 403);
    const name = String(data.name ?? "").trim();
    if (!name) return jsonError("Team name is required");
    if (name.length > 40) return jsonError("Team name must be 40 characters or fewer");
    const dupe = await db.team.findFirst({ where: { tenantId, name } });
    if (dupe) return jsonError(`A team called "${name}" already exists`);
    const team = await db.team.create({ data: { tenantId, name } });
    await audit({
      actor, actorRole: me.role, action: "team.created", resource: `team:${name}`,
      tenantName: me.tenantName, detail: "Small team group created",
    });
    return jsonOk({ ok: true, id: team.id, message: `Team "${name}" created` });
  }

  if (op === "team.rename") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can rename teams", 403);
    const name = String(data.name ?? "").trim();
    if (!name) return jsonError("Team name is required");
    if (name.length > 40) return jsonError("Team name must be 40 characters or fewer");
    const team = await db.team.findFirst({ where: { id, tenantId } });
    if (!team) return jsonError("Team not found", 404);
    const dupe = await db.team.findFirst({ where: { tenantId, name, NOT: { id } } });
    if (dupe) return jsonError(`A team called "${name}" already exists`);
    await db.team.update({ where: { id }, data: { name } });
    await audit({
      actor, actorRole: me.role, action: "team.renamed", resource: `team:${name}`,
      tenantName: me.tenantName, detail: `Team renamed from "${team.name}"`,
    });
    return jsonOk({ ok: true, message: `Team renamed to "${name}"` });
  }

  if (op === "team.delete") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can delete teams", 403);
    const team = await db.team.findFirst({ where: { id, tenantId } });
    if (!team) return jsonError("Team not found", 404);
    // Members fall back to no team (onDelete: SetNull in the schema).
    await db.team.delete({ where: { id } });
    await audit({
      actor, actorRole: me.role, action: "team.deleted", resource: `team:${team.name}`,
      tenantName: me.tenantName, detail: "Small team group deleted; members unassigned",
    });
    return jsonOk({ ok: true, message: `Team "${team.name}" deleted` });
  }

  if (op === "member.team") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can assign team membership", 403);
    const m = await db.member.findFirst({ where: { id, tenantId } });
    if (!m) return jsonError("Member not found", 404);
    let teamId: string | null = null;
    if (data.teamId !== null && data.teamId !== undefined && data.teamId !== "") {
      const team = await db.team.findFirst({ where: { id: String(data.teamId), tenantId } });
      if (!team) return jsonError("Team not found in this workspace", 404);
      teamId = team.id;
    }
    await db.member.update({ where: { id }, data: { teamId } });
    const teamName = teamId ? (await db.team.findUnique({ where: { id: teamId } }))?.name : null;
    await audit({
      actor, actorRole: me.role, action: "member.team_assigned", resource: `member:${id}`,
      tenantName: me.tenantName, detail: teamName ? `Assigned to team "${teamName}"` : "Removed from team",
    });
    return jsonOk({ ok: true, message: teamName ? `Moved to team "${teamName}"` : "Removed from team" });
  }

  // ── Signing certificates (X.509 / PKCS#12) ──
  if (op === "cert.create") {
    const commonName = String(data.commonName ?? "").trim();
    const organization = String(data.organization ?? "").trim() || null;
    const email = String(data.email ?? "").trim() || null;
    const purpose = data.purpose === "sealing" ? "sealing" : "signing";
    if (purpose === "sealing" && !adminRoles(me)) return jsonError("Workspace administrator access required", 403);
    const days = Math.min(1095, Math.max(30, Number(data.days ?? 365)));
    if (!Number.isFinite(days)) return jsonError("Invalid certificate lifetime");
    if (commonName.length < 3) return jsonError("Certificate name (CN) is required - e.g. “StålFe Signing 2026”");
    if (email && !/.+@.+\..+/.test(email)) return jsonError("Enter a valid email or leave it empty");
    const pendingCount = await db.signingCertificate.count({ where: { tenantId, status: "PENDING" } });
    if (pendingCount >= 5) return jsonError("Too many pending certificates - provision or delete the existing ones first");
    const cert = await db.signingCertificate.create({
      data: {
        tenantId, userId: me.id, commonName, organization, email, purpose, validityDays: days,
        status: "PENDING",
        // Placeholder identity - replaced with real values when provisioned via OpenSSL.
        serialNumber: "PENDING", thumbprint: "PENDING", issuer: "Pending issuance",
        notBefore: new Date(), notAfter: new Date(Date.now() + days * 86400_000),
      },
    });
    await audit({
      actor, actorRole: me.role, action: "certificate.requested", resource: `certificate:${cert.id}`,
      tenantName: me.tenantName, detail: `CN=${commonName}, ${days} days, purpose=${purpose}`,
    });
    return jsonOk({ ok: true, message: `Certificate “${commonName}” requested - provision it in one click when ready`, id: cert.id });
  }

  if (op === "cert.provision") {
    const cert = await db.signingCertificate.findFirst({ where: { id, tenantId } });
    if (!cert) return jsonError("Certificate not found", 404);
    if (cert.purpose === "sealing" && !adminRoles(me)) return jsonError("Workspace administrator access required for sealing certificates", 403);
    if (cert.userId !== me.id && !adminRoles(me)) return jsonError("Only the certificate owner or a workspace admin can provision it", 403);
    if (cert.status !== "PENDING") return jsonError("Only pending certificates can be provisioned");
    const passphrase = String(data.passphrase ?? "");
    try {
      const sealing = cert.purpose === "sealing";
      const issued = await issueSigningCertificate({
        commonName: cert.commonName,
        organization: cert.organization ?? undefined,
        email: cert.email ?? undefined,
        days: cert.validityDays,
        purpose: cert.purpose,
        passphrase,
        keepPrivateKey: sealing,
      });
      // A sealing certificate becomes the workspace seal identity at once when
      // none is active: seals switch to it with no further step.
      const autoActivate = sealing && !(await db.signingCertificate.count({ where: { tenantId, purpose: "sealing", status: "ACTIVE" } }));
      await db.signingCertificate.update({
        where: { id },
        data: {
          status: autoActivate ? "ACTIVE" : "ISSUED",
          privateKeyEnc: sealing && issued.privateKeyPem ? sealSecret(issued.privateKeyPem) : null,
          pkcs12Base64: issued.pkcs12Base64,
          certificatePem: issued.certificatePem,
          serialNumber: issued.serialNumber,
          thumbprint: issued.thumbprint,
          issuer: issued.issuer,
          notBefore: issued.notBefore,
          notAfter: issued.notAfter,
        },
      });
      await audit({
        actor, actorRole: me.role, action: "certificate.issued", resource: `certificate:${cert.id}`,
        severity: "WARNING", tenantName: me.tenantName,
        detail: `Serial ${issued.serialNumber.slice(0, 16)}…, RSA-2048/SHA-256, expires ${issued.notAfter.toISOString().slice(0, 10)}`,
      });
      return jsonOk({
        ok: true,
        message: autoActivate
          ? `Sealing certificate issued and active: new seals are signed with “${cert.commonName}”`
          : `Certificate issued - serial ${issued.serialNumber.slice(0, 16)}… Download the .p12 bundle now`,
      });
    } catch (err) {
      return jsonError(err instanceof Error ? err.message : "Certificate issuance failed", 500);
    }
  }

  if (op === "cert.activate") {
    const cert = await db.signingCertificate.findFirst({ where: { id, tenantId } });
    if (!cert) return jsonError("Certificate not found", 404);
    if (cert.purpose === "sealing" && !adminRoles(me)) return jsonError("Workspace administrator access required for sealing certificates", 403);
    if (cert.status !== "ISSUED") return jsonError("Only issued certificates can be activated");
    if (cert.notAfter.getTime() < Date.now()) return jsonError("This certificate has expired");
    if (cert.userId !== me.id && !adminRoles(me)) return jsonError("Only the certificate owner or a workspace admin can activate it", 403);
    if (cert.purpose === "sealing" && !cert.privateKeyEnc) {
      return jsonError("The server does not hold this certificate's key, so it cannot seal. Issue a new sealing certificate or import one with its key.");
    }
    // One active certificate per purpose - deactivate the others.
    await db.signingCertificate.updateMany({
      where: { tenantId, purpose: cert.purpose, status: "ACTIVE" },
      data: { status: "ISSUED" },
    });
    await db.signingCertificate.update({ where: { id }, data: { status: "ACTIVE" } });
    await audit({
      actor, actorRole: me.role, action: "certificate.activated", resource: `certificate:${cert.id}`,
      severity: "WARNING", tenantName: me.tenantName, detail: `${cert.purpose} certificate is now live`,
    });
    return jsonOk({
      ok: true,
      message: cert.purpose === "sealing"
        ? `“${cert.commonName}” now signs this workspace's sealed PDFs`
        : `“${cert.commonName}” is now the active ${cert.purpose} certificate`,
    });
  }

  if (op === "cert.revoke") {
    const cert = await db.signingCertificate.findFirst({ where: { id, tenantId } });
    if (!cert) return jsonError("Certificate not found", 404);
    if (cert.purpose === "sealing" && !adminRoles(me)) return jsonError("Workspace administrator access required for sealing certificates", 403);
    if (cert.userId !== me.id && !adminRoles(me)) return jsonError("Only the certificate owner or a workspace admin can revoke it", 403);
    if (!["ISSUED", "ACTIVE"].includes(cert.status)) return jsonError("Only issued or active certificates can be revoked");
    await db.signingCertificate.update({ where: { id }, data: { status: "REVOKED", revokedAt: new Date(), pkcs12Base64: null, privateKeyEnc: null } });
    await audit({
      actor, actorRole: me.role, action: "certificate.revoked", resource: `certificate:${cert.id}`,
      severity: "CRITICAL", tenantName: me.tenantName, detail: `Serial ${cert.serialNumber.slice(0, 16)}… revoked`,
    });
    return jsonOk({
      ok: true,
      message: cert.purpose === "sealing" && cert.status === "ACTIVE"
        ? "Certificate revoked and its key deleted. New seals are signed with the workspace evidence key until another sealing certificate is active."
        : "Certificate revoked and its stored key bundle deleted. Stop using any downloaded copy of the .p12 file.",
    });
  }

  if (op === "cert.import") {
    // Bring your own seal certificate: a PKCS#12 from a CA (for example one on
    // the Adobe Approved Trust List, or a QTSP seal certificate).
    if (!adminRoles(me)) return jsonError("Workspace administrator access required", 403);
    const b64 = String(data.pkcs12Base64 ?? "").replace(/^data:[^,]*,/, "").trim();
    const passphrase = String(data.passphrase ?? "");
    if (!b64) return jsonError("Choose a .p12 or .pfx file");
    const bundle = Buffer.from(b64, "base64");
    if (bundle.length < 100 || bundle.length > 64 * 1024) return jsonError("The file must be a PKCS#12 bundle under 64 KB");
    try {
      const opened = await openPkcs12(bundle, passphrase);
      const d = opened.description;
      const privateKeyEnc = sealSecret(opened.privateKeyPem, { requireEncryption: true });
      const duplicate = await db.signingCertificate.findFirst({ where: { tenantId, thumbprint: d.thumbprint, status: { not: "REVOKED" } } });
      if (duplicate) return jsonError("This certificate is already in the workspace", 409);
      const autoActivate = !(await db.signingCertificate.count({ where: { tenantId, purpose: "sealing", status: "ACTIVE" } }));
      const label = String(data.commonName ?? "").trim().slice(0, 120) || d.commonName;
      const cert = await db.signingCertificate.create({
        data: {
          tenantId, userId: me.id, commonName: label, organization: null, email: null,
          purpose: "sealing", origin: "imported", status: autoActivate ? "ACTIVE" : "ISSUED",
          serialNumber: d.serialNumber, thumbprint: d.thumbprint, issuer: d.issuer,
          keyAlgorithm: d.keyAlgorithm, signatureAlgorithm: "SHA-256",
          notBefore: d.notBefore, notAfter: d.notAfter,
          validityDays: Math.max(1, Math.round((d.notAfter.getTime() - d.notBefore.getTime()) / 86_400_000)),
          certificatePem: opened.certificatePem, chainPem: opened.chainPem || null, privateKeyEnc,
        },
      });
      await audit({
        actor, actorRole: me.role, action: "certificate.imported", resource: `certificate:${cert.id}`,
        severity: "WARNING", tenantName: me.tenantName,
        detail: `Sealing certificate imported: ${d.subject}, issued by ${d.issuer}, expires ${d.notAfter.toISOString().slice(0, 10)}`,
      });
      return jsonOk({
        ok: true, id: cert.id,
        message: autoActivate
          ? `“${label}” imported and active: new seals are signed with it`
          : `“${label}” imported - activate it to sign seals with it`,
      });
    } catch (err) {
      if (err instanceof KeyVaultError) return jsonError(err.message, 409);
      return jsonError(err instanceof Error ? err.message : "The certificate could not be imported", 400);
    }
  }

  if (op === "cert.delete") {
    const cert = await db.signingCertificate.findFirst({ where: { id, tenantId } });
    if (!cert) return jsonError("Certificate not found", 404);
    if (cert.purpose === "sealing" && !adminRoles(me)) return jsonError("Workspace administrator access required for sealing certificates", 403);
    if (cert.userId !== me.id && !adminRoles(me)) return jsonError("Only the certificate owner or a workspace admin can delete it", 403);
    if (cert.status === "ACTIVE") return jsonError("Revoke the certificate before deleting it");
    await db.signingCertificate.delete({ where: { id } });
    return jsonOk({ ok: true, message: "Certificate deleted" });
  }

  // ── RFC 3161 Timestamp Authority ──
  if (op === "tsa.save") {
    const url = String(data.url ?? "").trim();
    // http:// is fine for RFC 3161: the reply is a signed token and the request
    // carries only a hash. Destinations are checked when a timestamp is requested.
    if (!/^https?:\/\/[^\s]+$/.test(url) || url.length > 300) return jsonError("Enter the TSA URL, starting with http:// or https://");
    const hashAlgorithm = ["SHA-256", "SHA-384", "SHA-512"].includes(String(data.hashAlgorithm)) ? String(data.hashAlgorithm) : "SHA-256";
    const authType = data.authType === "basic" ? "basic" : "none";
    const username = authType === "basic" ? String(data.username ?? "").trim() || null : null;
    const enabled = data.enabled === true;
    if (enabled && authType === "basic" && !username) return jsonError("Username is required for basic authentication");
    await db.tsaConfig.upsert({
      where: { tenantId },
      update: { url, hashAlgorithm, authType, username, enabled, updatedAt: new Date() },
      create: { tenantId, url, hashAlgorithm, authType, username, enabled },
    });
    await audit({
      actor, actorRole: me.role, action: "tsa.configured", resource: `tenant:${me.tenantSlug}`,
      tenantName: me.tenantName, detail: `TSA ${url} (${hashAlgorithm}) ${enabled ? "enabled" : "saved disabled"}`,
    });
    return jsonOk({ ok: true, message: `TSA configuration saved - ${url}` });
  }

  if (op === "tsa.test") {
    const tsa = await db.tsaConfig.findUnique({ where: { tenantId } });
    if (!tsa) return jsonError("Save a TSA configuration first");
    const started = Date.now();
    let status: string;
    let note: string;
    // A real RFC 3161 request for a throwaway digest: the same client, SSRF
    // policy and checks (status, imprint, nonce) that sealing uses.
    try {
      const hash: TsaHash = tsa.hashAlgorithm === "SHA-384" || tsa.hashAlgorithm === "SHA-512" ? tsa.hashAlgorithm : "SHA-256";
      const ts = await requestTimestamp(tsa.url, `docurama-tsa-test ${tenantId} ${new Date().toISOString()}`, hash);
      status = "OK";
      note = `Timestamp issued in ${Date.now() - started} ms: genTime ${ts.genTime.toISOString()}, serial ${ts.serial.slice(0, 16)}, ${hash}. ` +
        (tsa.enabled ? "Every seal in this workspace is timestamped by this authority." : "Enable it to timestamp this workspace's seals; until then the platform authority is used.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      status = /abort|timeout/i.test(msg) ? "TIMEOUT" : /certificate|tls|ssl/i.test(msg) ? "TLS_ERROR" : "UNREACHABLE";
      note = status === "TIMEOUT" ? "No timestamp within 10 seconds" : `No valid timestamp: ${msg}`;
    }
    await db.tsaConfig.update({
      where: { tenantId },
      data: { lastTestAt: new Date(), lastTestStatus: status, lastTestLatencyMs: Date.now() - started },
    });
    return jsonOk({ ok: status === "OK", message: note, status, latencyMs: Date.now() - started });
  }

  // ── eSign preferences ──
  if (op === "part11.save") {
    // 21 CFR Part 11 compliance mode - lives on the Account tab but shares
    // the EsignPreferences row with the eSign tab.
    const prefs = await ensureEsignPrefs(tenantId);
    const part11Mode = data.part11Mode === true;
    const requireReauth = data.requireReauth === true;
    const consentText = String(data.consentText ?? "").trim();
    if (part11Mode && consentText.length < 40) {
      return jsonError("Part 11 mode requires a signature agreement text of at least 40 characters");
    }
    await db.esignPreferences.update({
      where: { tenantId },
      data: { part11Mode, requireReauth, consentText: consentText || null, updatedAt: new Date() },
    });
    await audit({
      actor, actorRole: me.role, action: "part11_mode.updated", resource: `tenant:${me.tenantSlug}`,
      severity: "WARNING", tenantName: me.tenantName,
      detail: `21 CFR Part 11 mode ${part11Mode ? "enabled" : "disabled"}${part11Mode ? ` · re-auth ${requireReauth ? "required" : "optional"}` : ""}`,
    });
    return jsonOk({ ok: true, message: `Part 11 compliance mode ${part11Mode ? "enabled" : "disabled"} - ${prefs.consentVersion} agreement saved` });
  }

  if (op === "esign.save") {
    const format = String(data.filenameFormat ?? "");
    const check = validateFilenameFormat(format);
    if (!check.ok) return jsonError(check.error ?? "Invalid filename format");
    const signatureLevel = ["simple", "advanced", "qualified"].includes(String(data.signatureLevel)) ? String(data.signatureLevel) : "advanced";
    // Part 11, re-authentication and the consent text belong to Settings →
    // Account (op part11.save). This form may omit them: an omitted field is
    // kept, never reset — saving sealing preferences must not silently switch
    // Part 11 enforcement off or wipe the signature agreement.
    const part11Mode = data.part11Mode === true;
    const consentText = String(data.consentText ?? "").trim();
    if (part11Mode && consentText.length < 40) {
      return jsonError("Part 11 mode requires a signature agreement text of at least 40 characters");
    }
    // Default signer verification; omitted keeps the current default.
    const defaultSignerAuth = parseSignerAuthMethod(data.defaultSignerAuth);
    if (defaultSignerAuth === null) return jsonError("Unknown signer verification method");
    if (defaultSignerAuth && methodNeedsSms(defaultSignerAuth)
      && !smsGatewayReady(await db.smsGateway.findUnique({ where: { tenantId }, select: { provider: true, apiKey: true, status: true } }))) {
      return jsonError("An SMS verification default needs an SMS gateway (Settings → SMS) with Twilio or Vonage first");
    }
    await db.esignPreferences.upsert({
      where: { tenantId },
      update: {
        ...(defaultSignerAuth ? { defaultSignerAuth } : {}),
        allowMultipleSignatures: data.allowMultipleSignatures !== false,
        flattenFormFields: data.flattenFormFields !== false,
        filenameFormat: format,
        sealOnCompletion: data.sealOnCompletion !== false,
        ...(data.requireReauth !== undefined ? { requireReauth: data.requireReauth === true } : {}),
        signatureLevel,
        ...(data.part11Mode !== undefined ? { part11Mode } : {}),
        ...(data.consentText !== undefined ? { consentText: consentText || null } : {}),
        updatedAt: new Date(),
      },
      create: { tenantId, filenameFormat: format, signatureLevel, part11Mode, consentText: consentText || null,
        ...(defaultSignerAuth ? { defaultSignerAuth } : {}) },
    });
    await audit({
      actor, actorRole: me.role, action: "esign_settings.updated", resource: `tenant:${me.tenantSlug}`,
      tenantName: me.tenantName,
      detail: `filename=${format} · level=${signatureLevel}` + (data.part11Mode !== undefined ? ` · Part 11 ${part11Mode ? "on" : "off"}` : "") +
        (defaultSignerAuth ? ` · signer verification ${defaultSignerAuth}` : ""),
    });
    return jsonOk({ ok: true, message: "Digital signature preferences saved" });
  }

  // ── Personalization: logo, email wording, after signing ──
  if (op === "personalization.save") {
    // Only what differs from the default wording is stored.
    const submitted = parseEmailOverrides(JSON.stringify(data.emailTemplates ?? {}));
    const templates: Record<string, { subject?: string; body?: string }> = {};
    for (const kind of EDITABLE_EMAILS) {
      const t = submitted[kind];
      if (!t) continue;
      const subject = t.subject && t.subject !== EMAIL_DEFAULTS[kind].subject ? t.subject : undefined;
      const body = t.body && t.body !== EMAIL_DEFAULTS[kind].body ? t.body : undefined;
      if (subject || body) templates[kind] = { ...(subject ? { subject } : {}), ...(body ? { body } : {}) };
    }
    const completedMessage = String(data.completedMessage ?? "").trim().slice(0, 1000) || null;
    const redirectLabel = String(data.redirectLabel ?? "").trim().slice(0, 40) || null;
    const rawUrl = String(data.redirectUrl ?? "").trim();
    let redirectUrl: string | null = null;
    if (rawUrl) {
      let url: URL;
      try { url = new URL(rawUrl); } catch { return jsonError("The redirect link must be a full URL, like https://yourcompany.com/thanks"); }
      if (url.protocol !== "https:" || url.username || url.password || rawUrl.length > 500) {
        return jsonError("The redirect link must be an https:// address (at most 500 characters)");
      }
      redirectUrl = url.toString();
    }
    const confetti = data.confetti === true;
    const emailTemplates = Object.keys(templates).length ? JSON.stringify(templates) : null;
    await db.personalization.upsert({
      where: { tenantId },
      create: { tenantId, emailTemplates, completedMessage, redirectUrl, redirectLabel, confetti },
      update: { emailTemplates, completedMessage, redirectUrl, redirectLabel, confetti, updatedAt: new Date() },
    });
    await audit({
      actor, actorRole: me.role, action: "personalization.updated", resource: `tenant:${me.tenantSlug}`, tenantName: me.tenantName,
      detail: `${Object.keys(templates).length} custom email template(s)${redirectUrl ? `, redirect to ${new URL(redirectUrl).host}` : ""}${confetti ? ", confetti" : ""}`,
    });
    return jsonOk({ ok: true, message: "Personalization saved" });
  }

  if (op === "personalization.logo") {
    if (data.image === null) {
      await db.personalization.upsert({
        where: { tenantId }, create: { tenantId }, update: { logo: null, logoSha256: null, updatedAt: new Date() },
      });
      return jsonOk({ ok: true, message: "Logo removed" });
    }
    const m = typeof data.image === "string" ? /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(data.image) : null;
    const bytes = m ? Buffer.from(m[2], "base64") : Buffer.alloc(0);
    const kind = m?.[1];
    const magic = kind === "png" ? bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      : kind === "jpeg" ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : kind === "webp" ? bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP" : false;
    if (!m || !bytes.length || bytes.length > 256 * 1024 || !magic) return jsonError("Upload a PNG, JPEG or WebP logo under 256 KB");
    const logoSha256 = createHash("sha256").update(bytes).digest("hex");
    await db.personalization.upsert({
      where: { tenantId },
      create: { tenantId, logo: data.image as string, logoSha256 },
      update: { logo: data.image as string, logoSha256, updatedAt: new Date() },
    });
    await audit({ actor, actorRole: me.role, action: "personalization.logo", resource: `tenant:${me.tenantSlug}`, tenantName: me.tenantName, detail: `logo ${logoSha256.slice(0, 12)}` });
    return jsonOk({ ok: true, message: "Logo updated", logoUrl: `/api/branding/logo/${logoSha256}` });
  }

  // ── Notifications: SMTP, alerts, reminder jobs ──
  if (op === "notifications.save") {
    const n = await ensureNotificationSettings(tenantId);
    const smtpHost = String(data.smtpHost ?? "").trim() || null;
    const smtpPort = Math.min(65535, Math.max(1, Number(data.smtpPort ?? 587)));
    const smtpFrom = String(data.smtpFrom ?? "").trim();
    const smtpPassword = String(data.smtpPassword ?? "");
    const digestTime = String(data.digestTime ?? "09:00");
    const quietHoursStart = String(data.quietHoursStart ?? "21:00");
    const quietHoursEnd = String(data.quietHoursEnd ?? "08:00");
    const reminderMode = ["manual", "user_job", "platform_job"].includes(String(data.reminderMode)) ? String(data.reminderMode) : "manual";
    const reminderIntervalDays = Math.min(30, Math.max(1, Number(data.reminderIntervalDays ?? 3)));
    const reminderMaxCount = Math.min(20, Math.max(0, Number(data.reminderMaxCount ?? 5)));
    const escalateAfterDays = Math.min(60, Math.max(1, Number(data.escalateAfterDays ?? 7)));
    if (smtpHost && !HOSTNAME_RE.test(smtpHost) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(smtpHost)) {
      return jsonError("SMTP host must be a hostname or IP address");
    }
    if (!TIME_RE.test(digestTime) || !TIME_RE.test(quietHoursStart) || !TIME_RE.test(quietHoursEnd)) {
      return jsonError("Times must use the 24h HH:MM format");
    }
    if (!smtpFrom.includes("@")) return jsonError("From address must be a valid email");
    if (smtpHost && ![25, 465, 587, 2525].includes(smtpPort)) return jsonError("SMTP port must be 25, 465, 587 or 2525");
    const smtpUser = String(data.smtpUser ?? "").trim() || null;
    const smtpSecure = data.smtpSecure !== false;
    // Changed relay settings must pass a new test before mail goes through them.
    const relayChanged = smtpHost !== n.smtpHost || smtpPort !== n.smtpPort || smtpUser !== n.smtpUser ||
      smtpFrom !== n.smtpFrom || smtpSecure !== n.smtpSecure || Boolean(smtpPassword);
    await db.notificationSettings.update({
      where: { tenantId },
      data: {
        smtpHost, smtpPort, smtpUser,
        ...(relayChanged ? { smtpLastTestStatus: null, smtpLastTestAt: null } : {}),
        // Empty = keep the existing one; stored encrypted under the key vault.
        smtpPassword: smtpPassword ? sealSecret(smtpPassword) : n.smtpPassword,
        smtpFrom, smtpSecure,
        alertOnSent: data.alertOnSent !== false,
        alertOnViewed: data.alertOnViewed === true,
        alertOnSigned: data.alertOnSigned !== false,
        alertOnCompleted: data.alertOnCompleted !== false,
        alertOnDeclined: data.alertOnDeclined !== false,
        dailyDigest: data.dailyDigest === true,
        digestTime,
        reminderMode, reminderIntervalDays, reminderMaxCount,
        quietHoursStart, quietHoursEnd,
        skipWeekends: data.skipWeekends !== false,
        escalateToSms: data.escalateToSms === true,
        escalateAfterDays,
        updatedAt: new Date(),
      },
    });
    await audit({
      actor, actorRole: me.role, action: "notification_settings.updated", resource: `tenant:${me.tenantSlug}`,
      tenantName: me.tenantName,
      detail: `SMTP ${smtpHost ? `override (${smtpHost})` : "platform default"} · reminders=${reminderMode} every ${reminderIntervalDays}d (max ${reminderMaxCount})`,
    });
    return jsonOk({ ok: true, message: smtpHost && (relayChanged || n.smtpLastTestStatus !== "OK")
      ? "Notification settings saved. Send a test email: your SMTP server is used once the test succeeds."
      : "Notification settings saved." });
  }

  if (op === "smtp.test") {
    const n = await ensureNotificationSettings(tenantId);
    if (!n.smtpHost) return jsonError("Enter and save your SMTP server first. Without one, email goes through the platform relay.");
    let result: { ok: boolean; message: string };
    try {
      const address = await vetSmtpHost(n.smtpHost, n.smtpPort);
      result = await testSmtpConnection({
        host: n.smtpHost, address, port: n.smtpPort, user: n.smtpUser ?? undefined, pass: readSmtpSecret(n.smtpPassword) ?? undefined,
        tls: n.smtpSecure, from: n.smtpFrom, to: me.email,
      });
    } catch (error) {
      result = { ok: false, message: `SMTP verification failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    await db.notificationSettings.update({ where: { tenantId }, data: {
      smtpLastTestAt: new Date(), smtpLastTestStatus: result.ok ? "OK" : "FAILED",
    } });
    if (!result.ok) return jsonError(result.message, 400);
    return jsonOk({ ok: true, delivered: true, message: result.message });
  }

  if (op === "reminders.run") {
    // A preview of the worker's next pass (src/lib/reminders.ts), with its rules.
    const n = await ensureNotificationSettings(tenantId);
    const now = new Date();

    const active = await db.envelope.findMany({
      where: { tenantId, status: { in: ["SENT", "PARTIALLY_SIGNED"] } },
      include: { recipients: true },
      orderBy: { createdAt: "asc" },
      take: 200,
    });

    const due: { code: string; title: string; ageDays: number; reminders: number; reason: string }[] = [];
    let skippedQuiet = 0, skippedWeekend = 0, skippedThrottle = 0, skippedMax = 0, manualOnly = 0;
    for (const e of active) {
      const ageDays = Math.floor((now.getTime() - e.createdAt.getTime()) / 86400_000);
      const decision = reminderDecision(n, e, now);
      if (!decision.due) {
        if (decision.skip === "manual") manualOnly++;
        else if (decision.skip === "max") skippedMax++;
        else if (decision.skip === "throttle") skippedThrottle++;
        else if (decision.skip === "weekend") skippedWeekend++;
        else skippedQuiet++;
        continue;
      }
      due.push({ code: e.publicCode, title: e.title, ageDays, reminders: e.reminderCount, reason: decision.reason });
    }
    const inQuietHours = skippedQuiet > 0;
    const weekend = skippedWeekend > 0;
    await db.notificationSettings.update({
      where: { tenantId },
      data: { reminderJobLastRunAt: now },
    });
    return jsonOk({
      ok: true,
      dryRun: true,
      message: `Reminder preview: ${due.length} envelope${due.length === 1 ? "" : "s"} due now (the background job sends them) · ${skippedThrottle} throttled · ${skippedMax} at max reminders · ${manualOnly} manual-only`,
      due,
      stats: { active: active.length, due: due.length, skippedQuiet, skippedWeekend, skippedThrottle, skippedMax, manualOnly, inQuietHours, weekend },
    });
  }

  if (op === "envelope.auto-remind") {
    const e = await db.envelope.findFirst({ where: { id, tenantId } });
    if (!e) return jsonError("Envelope not found", 404);
    if (!["SENT", "PARTIALLY_SIGNED"].includes(e.status)) return jsonError("Auto-remind applies to active envelopes only");
    const enabled = data.enabled === true;
    await db.envelope.update({ where: { id }, data: { autoRemind: enabled } });
    return jsonOk({ ok: true, message: enabled ? "Auto-remind enabled for this envelope" : "Auto-remind disabled" });
  }

  // ── SMS gateway ──
  if (op === "sms.save") {
    const provider = String(data.provider ?? "twilio");
    const meta = providerByKey(provider);
    if (!meta) return jsonError("Unknown SMS provider");
    const g = await ensureSmsGateway(tenantId);
    const apiKey = String(data.apiKey ?? "").trim();
    const apiSecret = String(data.apiSecret ?? "");
    const whatsappApiKey = String(data.whatsappApiKey ?? "");
    const whatsappProvider = data.whatsappProvider ? String(data.whatsappProvider) : null;
    const whatsappEnabled = data.whatsappEnabled === true;
    if (whatsappEnabled && !whatsappProvider) return jsonError("Choose a WhatsApp provider or disable the WhatsApp channel");
    const hasCreds = apiKey.length > 0;
    await db.smsGateway.update({
      where: { tenantId },
      data: {
        provider,
        apiKey: apiKey || g.apiKey,
        apiSecret: apiSecret || g.apiSecret,
        senderId: String(data.senderId ?? g.senderId ?? "DOCURAMA").slice(0, 11),
        lowCostMode: data.lowCostMode === true,
        whatsappEnabled, whatsappProvider,
        whatsappApiKey: whatsappApiKey || g.whatsappApiKey,
        status: hasCreds || (g.apiKey && provider === g.provider) ? "configured" : "not_configured",
        updatedAt: new Date(),
      },
    });
    await audit({
      actor, actorRole: me.role, action: "sms_gateway.updated", resource: `tenant:${me.tenantSlug}`,
      tenantName: me.tenantName, detail: `Provider ${meta.name}${whatsappEnabled ? ` + WhatsApp (${whatsappProvider})` : ""}`,
    });
    return jsonOk({ ok: true, message: `${meta.name} gateway saved${whatsappEnabled ? " with the WhatsApp channel" : ""}` });
  }

  if (op === "sms.test") {
    const gateway = await db.smsGateway.findUnique({ where: { tenantId } });
    if (!gateway || !(gateway.apiKey || gateway.whatsappApiKey)) return jsonError("Save gateway credentials first");
    const to = String(data.to ?? "").trim();
    if (!/^\+?[1-9]\d{6,14}$/.test(to.replace(/[\s-]/g, ""))) return jsonError("Enter an international phone number");
    if (!SUPPORTED_SMS_PROVIDERS.includes(gateway.provider)) {
      await db.smsGateway.update({ where: { tenantId }, data: {
        lastTestAt: new Date(), lastTestStatus: "CONFIGURATION_ONLY", lastTestTo: to, status: "configured",
      } });
      return jsonOk({ ok: true, configurationOnly: true, delivered: false,
        message: "Configuration saved. No message was sent: this provider has no sending adapter yet (Twilio and Vonage do).",
      });
    }
    // A real send through the adapter signer verification uses.
    try {
      await sendSmsThroughGateway(tenantId, normalizePhone(to)!, "Docurama: SMS gateway test. Signer verification codes will arrive like this.");
    } catch (error) {
      const message = (error instanceof Error ? error.message : "SMS delivery failed").slice(0, 300);
      await db.smsGateway.update({ where: { tenantId }, data: { lastTestAt: new Date(), lastTestTo: to, lastTestStatus: message, status: "error" } });
      return jsonError(message, 502);
    }
    await db.smsGateway.update({ where: { tenantId }, data: { lastTestAt: new Date(), lastTestTo: to, lastTestStatus: "OK", status: "tested" } });
    return jsonOk({ ok: true, delivered: true, message: "Test SMS accepted by the gateway." });
  }

  if (op === "create-key") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can create API keys", 403);
    if (!(await apiAccessAllowed(tenantId))) return jsonError("Your workspace plan does not include API access. Upgrade to Business or Enterprise.", 403);
    const name = String(data.name ?? "").trim();
    const scope = ["READONLY", "ENVELOPES", "TEMPLATES", "FULL"].includes(String(data.scope)) ? String(data.scope) : "READONLY";
    if (!name) return jsonError("Key name is required");
    const suffix = randomBytes(4).toString("hex");
    const prefix = `dk_live_${suffix.slice(0, 4)}`;
    const fullKey = `${prefix}${suffix}${randomBytes(6).toString("hex")}`;
    await db.apiKey.create({
      data: { tenantId, name, prefix, secretHash: sha(fullKey), scope, createdBy: actor },
    });
    await audit({ actor, actorRole: me.role, action: "api_key.created", resource: `api_key:${prefix}`, severity: "WARNING", tenantName: me.tenantName });
    // The full key is returned exactly once - only its hash is stored.
    return jsonOk({ ok: true, message: `Key created - copy it now, it will not be shown again`, key: fullKey, prefix });
  }

  if (op === "revoke-key") {
    if (!adminRoles(me)) return jsonError("Only workspace owners and admins can revoke API keys", 403);
    const k = await db.apiKey.findFirst({ where: { id, tenantId } });
    if (!k) return jsonError("Key not found", 404);
    await db.apiKey.update({ where: { id }, data: { status: "REVOKED" } });
    await audit({ actor, actorRole: me.role, action: "api_key.revoked", resource: `api_key:${k.prefix}`, severity: "WARNING", tenantName: me.tenantName });
    return jsonOk({ ok: true, message: `Key ${k.prefix} revoked` });
  }

  // ── Webhooks ──
  if (op === "webhook.create") {
    const url = String(data.url ?? "").trim();
    const events = Array.isArray(data.events) ? (data.events as unknown[]).map(String).filter((e) => WEBHOOK_EVENTS.some((w) => w.event === e) || e === "*") : [];
    try {
      await assertSafeWebhookUrl(url);
    } catch (err) {
      return jsonError(err instanceof Error ? err.message : "Endpoint URL is not allowed");
    }
    if (events.length === 0) return jsonError("Subscribe to at least one event");
    const secret = `whsec_${randomBytes(24).toString("hex")}`;
    const endpoint = await db.webhookEndpoint.create({
      data: {
        tenantId,
        url,
        events: events.join("|"),
        secret,
        secretMasked: `••••••${secret.slice(-4)}`,
      },
    });
    await audit({ actor, actorRole: me.role, action: "webhook.created", resource: `webhook:${endpoint.id}`, severity: "WARNING", tenantName: me.tenantName, detail: url });
    // The signing secret is returned exactly once — stored retrievable (the
    // dispatcher HMACs with it) but never echoed again by any API.
    return jsonOk({ ok: true, message: `Endpoint registered - copy the signing secret now, it will not be shown again`, secret, endpointId: endpoint.id });
  }

  if (op === "webhook.delete") {
    const h = await db.webhookEndpoint.findFirst({ where: { id, tenantId } });
    if (!h) return jsonError("Endpoint not found", 404);
    await db.webhookEndpoint.delete({ where: { id } });
    await audit({ actor, actorRole: me.role, action: "webhook.deleted", resource: `webhook:${id}`, severity: "WARNING", tenantName: me.tenantName, detail: h.url });
    return jsonOk({ ok: true, message: "Endpoint deleted" });
  }

  if (op === "webhook.toggle") {
    const h = await db.webhookEndpoint.findFirst({ where: { id, tenantId } });
    if (!h) return jsonError("Endpoint not found", 404);
    const next = h.status === "PAUSED" ? "ACTIVE" : "PAUSED";
    await db.webhookEndpoint.update({ where: { id }, data: { status: next } });
    await audit({ actor, actorRole: me.role, action: `webhook.${next.toLowerCase()}`, resource: `webhook:${id}`, severity: "INFO", tenantName: me.tenantName });
    return jsonOk({ ok: true, message: `Endpoint ${next === "PAUSED" ? "paused" : "resumed"}` });
  }

  // ── MCP server ──
  if (op === "mcp.save") {
    const enabled = data.enabled === true;
    const transport = data.transport === "sse" ? "sse" : "streamable-http";
    const tools = Array.isArray(data.allowedTools) ? (data.allowedTools as unknown[]).map(String) : [];
    if (enabled && tools.length === 0) return jsonError("Enable at least one tool or keep the MCP server off");
    const rateLimitPerMin = Math.min(600, Math.max(10, Number(data.rateLimitPerMin ?? 60)));
    await db.mcpConfig.upsert({
      where: { tenantId },
      update: { enabled, transport, allowedTools: tools.join(","), rateLimitPerMin, updatedAt: new Date() },
      create: { tenantId, enabled, transport, allowedTools: tools.join(",") || MCP_DEFAULT_TOOLS, rateLimitPerMin },
    });
    await audit({
      actor, actorRole: me.role, action: "mcp_server.updated", resource: `tenant:${me.tenantSlug}`,
      severity: "WARNING", tenantName: me.tenantName,
      detail: `MCP ${enabled ? "enabled" : "disabled"} (${transport}, ${tools.length} tools, ${rateLimitPerMin}/min)`,
    });
    return jsonOk({ ok: true, message: `MCP server ${enabled ? "enabled" : "disabled"} - ${tools.length} tool${tools.length === 1 ? "" : "s"} exposed at /api/mcp` });
  }

  return jsonError(`Unsupported operation: ${op}`);
}
