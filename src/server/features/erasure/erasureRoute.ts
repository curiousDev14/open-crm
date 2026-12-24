import { env } from "cloudflare:workers";
import { z } from "zod";
import { OrganizationErasureService } from "@/server/features/erasure/services/OrganizationErasureService";
import { readSignedBody } from "@/server/lib/signedOperatorRequest";

// The operator's erasure endpoint (src/shared/erasure.ts), a public route
// because no operator is a member of the organization being erased. It
// answers 404 unless ERASURE_SECRET is set, and only to a request signed
// with it in the last five minutes (signedOperatorRequest.ts).
// The runbook sets the secret for an erasure and unsets it afterwards.

const MAX_BODY_BYTES = 4_096;

const requestSchema = z.discriminatedUnion("step", [
  z.object({
    organizationId: z.string().min(1).max(256),
    step: z.literal("inventory"),
  }),
  z.object({
    organizationId: z.string().min(1).max(256),
    step: z.literal("erase"),
    confirm: z.string(),
  }),
]);

export async function serveErasure(request: Request): Promise<Response> {
  const secret = env.ERASURE_SECRET?.trim();
  if (!secret) return new Response("Not found", { status: 404 });
  const body = await readSignedBody(request, {
    secret,
    headerPrefix: "erasure",
    maxBytes: MAX_BODY_BYTES,
  });
  if (body instanceof Response) return body;
  let parsed;
  try {
    parsed = requestSchema.safeParse(JSON.parse(body));
  } catch {
    parsed = null;
  }
  if (!parsed?.success) {
    return Response.json({ error: "Invalid request" }, { status: 400 });
  }
  const input = parsed.data;
  if (input.step === "erase" && input.confirm !== input.organizationId) {
    return Response.json(
      { error: "confirm must be the organization id" },
      { status: 400 },
    );
  }
  try {
    const result =
      input.step === "inventory"
        ? await OrganizationErasureService.inventory(input.organizationId)
        : await OrganizationErasureService.eraseNext(input.organizationId);
    return Response.json({ ok: true, result });
  } catch (error) {
    // The operator reads the reason, fixes it and runs the step again.
    const reason = error instanceof Error ? error.message : String(error);
    console.error("[erasure] a step failed", {
      organizationId: input.organizationId,
      step: input.step,
    });
    return Response.json({ error: reason }, { status: 500 });
  }
}
