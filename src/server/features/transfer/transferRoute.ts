import { env } from "cloudflare:workers";
import { z } from "zod";
import { OrganizationExportService } from "@/server/features/transfer/services/OrganizationExportService";
import { OrganizationImportService } from "@/server/features/transfer/services/OrganizationImportService";
import { readSignedBody } from "@/server/lib/signedOperatorRequest";
import { EXPORT_PATH } from "@/shared/transfer";

// The operator's routes for moving an organization between deployments
// (src/shared/transfer.ts): the export on the deployment it leaves, the
// import on the one it moves to. Public, as the erasure is, because no
// operator is a member of the organization; each answers 404 unless
// TRANSFER_SECRET is set, and only to a request signed with it in the last
// five minutes (signedOperatorRequest.ts). The runbook sets the secret on
// both Workers for the move and unsets it afterwards.

// A page of rows, or one object as base64 (images are at most 3 MB).
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
const MAX_EXPORT_BYTES = 4_096;

const organizationId = z.string().min(1).max(256);
const storedRow = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.null()]),
);
const ids = z.record(z.string(), z.string());

const exportSchema = z.discriminatedUnion("step", [
  z.object({ organizationId, step: z.literal("manifest") }),
  z.object({
    organizationId,
    step: z.literal("rows"),
    table: z.string(),
    after: z.number().int().nullable(),
  }),
  z.object({ organizationId, step: z.literal("users") }),
  z.object({
    organizationId,
    step: z.literal("objects"),
    cursor: z.string().nullable(),
  }),
  z.object({ organizationId, step: z.literal("object"), key: z.string() }),
]);

const rowsInput = {
  organizationId,
  from: organizationId,
  table: z.string(),
  rows: z.array(storedRow),
  users: ids,
};

const importSchema = z.discriminatedUnion("step", [
  z.object({
    organizationId,
    step: z.literal("begin"),
    tables: z.record(z.string(), z.array(z.string())),
    resume: z.boolean(),
  }),
  z.object({
    organizationId,
    step: z.literal("users"),
    users: z.array(storedRow),
    userIds: ids,
  }),
  z.object({ ...rowsInput, step: z.literal("rows") }),
  z.object({ ...rowsInput, step: z.literal("patch") }),
  z.object({
    organizationId,
    step: z.literal("object"),
    key: z.string().min(1).max(1024),
    contentType: z.string().nullable(),
    base64: z.string(),
  }),
  z.object({ organizationId, step: z.literal("finish") }),
]);

type ExportInput = z.infer<typeof exportSchema>;
type ImportInput = z.infer<typeof importSchema>;

function runExport(input: ExportInput) {
  switch (input.step) {
    case "manifest":
      return OrganizationExportService.manifest(input.organizationId);
    case "rows":
      return OrganizationExportService.rows(
        input.organizationId,
        input.table,
        input.after,
      );
    case "users":
      return OrganizationExportService.users(input.organizationId);
    case "objects":
      return OrganizationExportService.objects(
        input.organizationId,
        input.cursor,
      );
    case "object":
      return OrganizationExportService.object(input.organizationId, input.key);
  }
}

function runImport(input: ImportInput) {
  switch (input.step) {
    case "begin":
      return OrganizationImportService.begin(input);
    case "users":
      return OrganizationImportService.users(input);
    case "rows":
      return OrganizationImportService.rows(input);
    case "patch":
      return OrganizationImportService.patch(input);
    case "object":
      return OrganizationImportService.object(input);
    case "finish":
      return OrganizationImportService.finish(input.organizationId);
  }
}

/** Runs one step: what it answers, or the reason it failed. */
async function answer(
  step: { organizationId: string; step: string; exporting: boolean },
  run: () => Promise<unknown>,
): Promise<Response> {
  try {
    return Response.json({ ok: true, result: await run() });
  } catch (error) {
    // The operator reads the reason, fixes it and runs the step again.
    const reason = error instanceof Error ? error.message : String(error);
    console.error("[transfer] a step failed", step);
    return Response.json({ error: reason }, { status: 500 });
  }
}

const invalid = () =>
  Response.json({ error: "Invalid request" }, { status: 400 });

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** Serves EXPORT_PATH and IMPORT_PATH. */
export async function serveTransfer(request: Request): Promise<Response> {
  const secret = env.TRANSFER_SECRET?.trim();
  if (!secret) return new Response("Not found", { status: 404 });
  const exporting = new URL(request.url).pathname === EXPORT_PATH;
  const body = await readSignedBody(request, {
    secret,
    headerPrefix: "transfer",
    maxBytes: exporting ? MAX_EXPORT_BYTES : MAX_IMPORT_BYTES,
  });
  if (body instanceof Response) return body;
  if (exporting) {
    const parsed = exportSchema.safeParse(parseJson(body));
    if (!parsed.success) return invalid();
    const input = parsed.data;
    return answer(
      { organizationId: input.organizationId, step: input.step, exporting },
      () => runExport(input),
    );
  }
  const parsed = importSchema.safeParse(parseJson(body));
  if (!parsed.success) return invalid();
  const input = parsed.data;
  return answer(
    { organizationId: input.organizationId, step: input.step, exporting },
    () => runImport(input),
  );
}
