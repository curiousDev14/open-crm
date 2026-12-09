import { env } from "cloudflare:workers";
import {
  ConfigurationError,
  getEveryAppUser,
  hasScope,
  type EveryAppUser,
} from "@every-app/sdk/server";
import { ensureEveryAppMembership } from "@/server/auth/delegated-organization";
import { organizationServed } from "@/server/auth/organization-served";
import { AppError } from "@/server/lib/errors";
import { ensureUserRecord } from "./delegated";
import type { EnsuredUserContext } from "./types";

// The gateway's organization roles are the CRM's: owners and admins manage
// fields, settings and everyone's records, members work the pipeline.
// Anything else gets the least.
const ROLES = new Set(["owner", "admin", "member"]);

// The Every App gateway signs in the person, checks they may open the CRM,
// and signs their identity onto every request it forwards
// (docs/maintainers/every-app.md). A deploy serves organizations one of two
// ways (organizationServed, src/server/auth/organization-served.ts): pinned to one organization, or shared
// by every organization of a hosted gateway.
//
// The token's organization is the CRM's organization, created on
// first use with the same id, so each organization's records stay its own,
// and the organization and role come from the signed token on this request,
// never from a member row: when the gateway removes a member, it stops
// signing tokens for them and nothing in the CRM still lets them in.
export async function resolveEveryAppContext(
  headers: Headers,
): Promise<EnsuredUserContext> {
  let user: EveryAppUser | null;
  try {
    // The SDK reads the identity headers only; the URL is never used.
    user = await getEveryAppUser(
      new Request("https://crm.invalid/", { headers }),
      env,
    );
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw new AppError(
        "AUTH_CONFIG_MISSING",
        `${error.message} Deploy the CRM to the gateway with \`everyapp deploy\`, or run it locally with \`pnpm dev\`.`,
      );
    }
    console.error("Every App identity verification failed:", error);
    throw new AppError("UNAUTHENTICATED");
  }
  if (!user) throw new AppError("UNAUTHENTICATED");
  // The app's own server functions and routes assume everything a
  // signed-in member may do, so they take only a credential that holds all
  // of it: a browser session, or a personal access token made without
  // scopes. A token limited by scopes reaches the CRM through its MCP tools
  // (docs/maintainers/mcp.md), where the gateway applies them.
  if (!hasScope(user, "*")) throw new AppError("FORBIDDEN");
  return resolveEveryAppUserContext(user);
}

/** The CRM user and organization for a verified gateway identity. */
export async function resolveEveryAppUserContext(
  user: EveryAppUser,
): Promise<EnsuredUserContext> {
  // The gateway always names an organization; a token without one has no
  // workspace to open.
  if (!user.orgId || !organizationServed(user.orgId)) {
    throw new AppError("UNAUTHENTICATED");
  }
  const role = ROLES.has(user.orgRole) ? user.orgRole : "member";
  const userEmail = await ensureUserRecord(user.id, user.email);
  const organizationId = await ensureEveryAppMembership({
    organizationId: user.orgId,
    userId: user.id,
    role,
  });
  return {
    userId: user.id,
    userEmail,
    organizationId,
    role,
  };
}
