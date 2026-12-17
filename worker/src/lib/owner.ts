// Defence in depth behind Cloudflare Access. Access already decides who reaches the
// Worker; this repeats that decision in code, so a policy that is widened by mistake
// (another identity provider, an "everyone" rule, another application's token) still
// cannot reach bank data. Both checks are optional and fail closed once configured.

export interface OwnerSettings {
  /** The Access application's audience tag; requests for any other application are refused. */
  ACCESS_AUD?: unknown;
  /** Comma-separated emails allowed through; compared case-insensitively. */
  ACCESS_OWNER_EMAILS?: unknown;
}

export async function isOwnerRequest(access: CloudflareAccessContext, settings: OwnerSettings): Promise<boolean> {
  return await ownerPrincipal(access, settings) !== undefined;
}

/**
 * Who is calling, once the audience and owner checks (see the file header) pass: the Access
 * identity's email (lowercased), or, when no owner list is set and Access gives no identity,
 * the Access application. Undefined when the request is refused. Binds the MCP server's requestState to its caller.
 */
export async function ownerPrincipal(access: CloudflareAccessContext, settings: OwnerSettings): Promise<string | undefined> {
  const expectedAud = configured(settings.ACCESS_AUD);
  if (expectedAud !== undefined && access.aud !== expectedAud) return undefined;

  const owners = configured(settings.ACCESS_OWNER_EMAILS)
    ?.split(",")
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email !== "");

  let email: string | undefined;
  try {
    const identity = (await access.getIdentity())?.email;
    email = typeof identity === "string" && identity.trim() !== "" ? identity.trim().toLowerCase() : undefined;
  } catch (error) {
    // With an owner list, the request is then refused; say why.
    console.warn(JSON.stringify({ message: "Access identity unavailable", errorType: error instanceof Error ? error.name : "UnknownError" }));
    email = undefined;
  }
  if (owners === undefined || owners.length === 0) return email ?? `access:${access.aud}`;
  return email !== undefined && owners.includes(email) ? email : undefined;
}

/** A setting's value when it is a non-empty string, trimmed. */
export function configured(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
