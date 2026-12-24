import { signErasureRequest } from "@/shared/erasure";

// The operator's routes (erasing an organization, moving one between
// deployments) are public, because no operator is a member of the
// organization they work on. Each request is signed with a secret set on the
// Worker only for that work, over its timestamp and body, and is taken only
// within five minutes of being signed, as OpenSEO's GDPR erasure endpoint.

const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/** Compares in time independent of where the strings differ. */
function sameText(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

/**
 * The body of a POST signed with `secret` in `x-<prefix>-timestamp` and
 * `x-<prefix>-signature`, or the response that refuses it.
 */
export async function readSignedBody(
  request: Request,
  options: { secret: string; headerPrefix: string; maxBytes: number },
): Promise<string | Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  // The body is read before it is checked, so bound it first.
  const length = Number(request.headers.get("content-length") ?? "NaN");
  if (!Number.isInteger(length) || length < 0 || length > options.maxBytes) {
    return new Response(
      `Content-Length required, at most ${Math.floor(options.maxBytes / 1024)} KB`,
      { status: 411 },
    );
  }
  const body = await request.text();
  const timestamp =
    request.headers.get(`x-${options.headerPrefix}-timestamp`) ?? "";
  const signature =
    request.headers.get(`x-${options.headerPrefix}-signature`) ?? "";
  const at = Number(timestamp);
  const fresh =
    Boolean(timestamp && signature) &&
    Number.isFinite(at) &&
    Math.abs(Date.now() - at) <= MAX_CLOCK_SKEW_MS;
  if (
    !fresh ||
    !sameText(
      signature,
      await signErasureRequest(options.secret, timestamp, body),
    )
  ) {
    return new Response("Unauthorized", { status: 401 });
  }
  return body;
}
