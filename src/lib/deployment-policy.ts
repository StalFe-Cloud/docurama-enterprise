/** Server-side installation policy. Dedicated installations are invitation-only.
 * Compose forwards optional variables as blank: blank means unset (the default). */
export function isSingleTenantDeployment(): boolean {
  return ["selfhost", "self_hosted", "self-hosted", "private_cloud", "private-cloud"].includes(
    (process.env.DOCURAMA_DEPLOYMENT_MODE?.trim() || "saas").toLowerCase(),
  );
}

export function publicRegistrationAllowed(): boolean {
  return !isSingleTenantDeployment() &&
    (process.env.DOCURAMA_PUBLIC_REGISTRATION?.trim() || "true").toLowerCase() === "true";
}

/**
 * Call inside the transaction that creates a tenant. A dedicated installation
 * can bootstrap its first tenant only through a pre-provisioned platform admin.
 * Registration never bootstraps an installation, even when its database is empty.
 */
export function tenantCreationAllowed(actorRole: string, tenantCount: number): boolean {
  if (isSingleTenantDeployment()) return actorRole === "PLATFORM_ADMIN" && tenantCount === 0;
  return actorRole === "PLATFORM_ADMIN" || publicRegistrationAllowed();
}
