import { env } from "cloudflare:workers";

// Whether this Worker serves `organizationId`:
//
// - Pinned (`everyapp deploy`, and `everyapp dev`'s stub organization):
//   EVERY_APP_ORG_ID names the one organization it serves. The audience
//   already names this app; the pin keeps another organization's install of
//   it out.
// - Shared (`everyapp deploy --shared` on a hosted gateway): EVERYAPP_SHARED
//   is set and nothing pins it, so it serves the organization each signed
//   token names, and every read and write is scoped by that organization.
// - Neither: a Worker deployed some other way. It serves nobody rather than
//   everybody.
export function organizationServed(organizationId: string): boolean {
  const pinned = env.EVERY_APP_ORG_ID;
  if (pinned) return organizationId === pinned;
  const shared = env.EVERYAPP_SHARED;
  return shared === "1" || shared === "true";
}
