import { env } from "cloudflare:workers";
import { ErasureRepository } from "@/server/features/erasure/repositories/ErasureRepository";
import {
  SKIPPED_TABLES,
  TransferRepository,
} from "@/server/features/transfer/repositories/TransferRepository";
import { TRANSFER_FORMAT } from "@/shared/transfer";

// Reading one organization out of this deployment, for the operator's script
// (scripts/transfer-organization.ts), which writes it to disk a page at a
// time, so no request holds a large workspace. Nothing here writes: an export
// can be read again as often as needed. It is a copy of the moment each page
// is read, so the runbook has the organization stop working first.

const ROWS_PER_PAGE = 200;
const OBJECTS_PER_PAGE = 500;

function bucket(): R2Bucket | null {
  return Reflect.get(env, "R2") ?? null;
}

/** The R2 prefixes the organization's objects live under, as the erasure has them. */
const prefixes = (organizationId: string) => [
  `${organizationId}/`,
  `builder-attachments/${organizationId}/`,
];

function tableNamed(name: string) {
  const info = TransferRepository.organizationTables().find(
    (one) => one.name === name,
  );
  if (!info) throw new Error(`No table ${name} is part of an export.`);
  return info;
}

/** What the organization holds: its tables with their columns and counts. */
async function manifest(organizationId: string) {
  const [exists, counts] = await Promise.all([
    ErasureRepository.organizationExists(organizationId),
    ErasureRepository.rowCounts(organizationId),
  ]);
  return {
    format: TRANSFER_FORMAT,
    organizationId,
    exists,
    exportedAt: new Date().toISOString(),
    tables: Object.fromEntries(
      TransferRepository.organizationTables().map((info) => [
        info.name,
        { columns: info.columns, rows: counts[info.name] ?? 0 },
      ]),
    ),
    userColumns: TransferRepository.userTable().columns,
    skipped: Object.fromEntries(
      Object.keys(SKIPPED_TABLES).map((name) => [
        name,
        { rows: counts[name] ?? 0, why: SKIPPED_TABLES[name] },
      ]),
    ),
  };
}

async function rows(
  organizationId: string,
  table: string,
  after: number | null,
) {
  return TransferRepository.readRows(
    tableNamed(table),
    organizationId,
    after,
    ROWS_PER_PAGE,
  );
}

async function users(organizationId: string) {
  return { users: await TransferRepository.referencedUsers(organizationId) };
}

/**
 * A page of the organization's object keys, across both prefixes. The cursor
 * is `<prefix index>:<R2 cursor>`.
 */
async function objects(organizationId: string, cursor: string | null) {
  const r2 = bucket();
  if (!r2) return { objects: [], cursor: null };
  const [indexText, r2Cursor] = cursor
    ? [
        cursor.slice(0, cursor.indexOf(":")),
        cursor.slice(cursor.indexOf(":") + 1),
      ]
    : ["0", ""];
  const index = Number(indexText);
  const prefix = prefixes(organizationId)[index];
  if (prefix === undefined) return { objects: [], cursor: null };
  const page = await r2.list({
    prefix,
    cursor: r2Cursor || undefined,
    limit: OBJECTS_PER_PAGE,
  });
  const next = page.truncated
    ? `${index}:${page.cursor}`
    : index + 1 < prefixes(organizationId).length
      ? `${index + 1}:`
      : null;
  return {
    objects: page.objects.map((listed) => ({
      key: listed.key,
      size: listed.size,
    })),
    cursor: next,
  };
}

function toBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** One of the organization's objects, base64, with its content type. */
async function object(organizationId: string, key: string) {
  if (!prefixes(organizationId).some((prefix) => key.startsWith(prefix))) {
    throw new Error("That object is not the organization's.");
  }
  const r2 = bucket();
  const found = r2 ? await r2.get(key) : null;
  if (!found) throw new Error(`No object ${key}.`);
  return {
    key,
    contentType: found.httpMetadata?.contentType ?? null,
    base64: toBase64(await found.arrayBuffer()),
  };
}

export const OrganizationExportService = {
  manifest,
  rows,
  users,
  objects,
  object,
};
