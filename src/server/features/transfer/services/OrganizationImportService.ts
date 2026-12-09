import { env } from "cloudflare:workers";
import { ensureEveryAppOrganization } from "@/server/auth/delegated-organization";
import { ErasureRepository } from "@/server/features/erasure/repositories/ErasureRepository";
import {
  TransferRepository,
  type TableInfo,
} from "@/server/features/transfer/repositories/TransferRepository";
import { moveObjectKey, type StoredRow } from "@/shared/transfer";

// Writing an exported organization into this deployment, for the operator's
// script (scripts/transfer-organization.ts). The target is the business's own
// copy: its gateway gives the organization and its people new ids, so every
// row is moved onto them as it is written:
//
// - `organization_id` becomes the target organization;
// - a column that names a user becomes that user's id on the target (matched
//   by email, the gateway's own key for a person);
// - the paths of stored images and attachments move under the new
//   organization, as do the R2 objects they name.
//
// Tables are written parents first (`plan`). Where two tables name each other
// (a company's primary contact, a contact's company), the column that closes
// the loop is written empty, then set once both tables are in (`patch`).
// Every write leaves a row already there alone, so an import that stops is
// simply run again.

/** Tables the target may already hold rows of before an import. */
const PRESENT_BEFORE_IMPORT = new Set([
  "member",
  "workspace",
  "workspace_profile",
  "mailbox_sync",
  "mailbox_connection",
  "oauth_state",
  "slack_oauth_state",
]);

type Plan = { order: string[]; deferred: Record<string, string[]> };

/**
 * The order to write the tables in, each after the tables it references,
 * and the nullable columns written last to break a loop.
 */
function plan(tables: TableInfo[]): Plan {
  const names = new Set(tables.map((info) => info.name));
  const pending = new Map(
    tables.map((info) => [
      info.name,
      info.references.filter(
        (reference) =>
          names.has(reference.table) && reference.table !== info.name,
      ),
    ]),
  );
  const order: string[] = [];
  const deferred: Record<string, string[]> = {};
  while (pending.size > 0) {
    const ready = [...pending].find(([, references]) =>
      references.every((reference) => !pending.has(reference.table)),
    );
    if (ready) {
      order.push(ready[0]);
      pending.delete(ready[0]);
      continue;
    }
    // A loop: break it at a table on it whose references into the rest can
    // all start empty.
    const onLoop = (name: string) => {
      const seen = new Set<string>();
      const stack = [name];
      while (stack.length > 0) {
        for (const reference of pending.get(stack.pop() ?? "") ?? []) {
          if (reference.table === name) return true;
          if (!seen.has(reference.table)) {
            seen.add(reference.table);
            stack.push(reference.table);
          }
        }
      }
      return false;
    };
    const breakable = [...pending].find(([name, references]) => {
      const info = tables.find((one) => one.name === name);
      return (
        info?.hasId &&
        onLoop(name) &&
        references
          .filter((reference) => pending.has(reference.table))
          .every((reference) => info.nullable.has(reference.column))
      );
    });
    if (!breakable) {
      throw new Error(
        `Tables reference each other with no nullable column: ${[...pending.keys()].join(", ")}`,
      );
    }
    const [name, references] = breakable;
    deferred[name] = references
      .filter((reference) => pending.has(reference.table))
      .map((reference) => reference.column);
    pending.set(
      name,
      references.filter((reference) => !pending.has(reference.table)),
    );
  }
  return { order, deferred };
}

function tableNamed(name: string) {
  const info = TransferRepository.organizationTables().find(
    (one) => one.name === name,
  );
  if (!info) throw new Error(`No table ${name} takes an import.`);
  return info;
}

/** Where images.ts serves an organization's stored images from. */
const imagePath = (organizationId: string) =>
  `/api/images/${encodeURIComponent(organizationId)}/`;

/** A row of the source moved onto the target's organization and people. */
function moveRow(
  info: TableInfo,
  row: StoredRow,
  move: { from: string; to: string; users: Record<string, string> },
): StoredRow {
  const userColumns = new Set(
    info.references
      .filter((reference) => reference.table === "user")
      .map((reference) => reference.column),
  );
  const moved: StoredRow = {};
  for (const [column, value] of Object.entries(row)) {
    if (!info.columns.includes(column)) {
      throw new Error(`${info.name} has no column ${column} here.`);
    }
    if (column === "organization_id") {
      moved[column] = move.to;
    } else if (userColumns.has(column) && typeof value === "string") {
      moved[column] = move.users[value] ?? value;
    } else if (typeof value === "string") {
      moved[column] = moveObjectKey(value, move.from, move.to)
        .replaceAll(imagePath(move.from), imagePath(move.to))
        .replaceAll(
          `builder-attachments/${move.from}/`,
          `builder-attachments/${move.to}/`,
        );
    } else {
      moved[column] = value;
    }
  }
  return moved;
}

/**
 * Checks the target can take the export, and creates the organization. A
 * target that already holds the organization's records is refused unless
 * the import is being resumed.
 */
async function begin(input: {
  organizationId: string;
  tables: Record<string, string[]>;
  resume: boolean;
}) {
  const pinned = env.EVERY_APP_ORG_ID;
  if (pinned && pinned !== input.organizationId) {
    throw new Error(
      `This CRM serves organization ${pinned}; import into that one.`,
    );
  }
  const here = TransferRepository.organizationTables();
  const missing = Object.entries(input.tables).flatMap(([name, columns]) => {
    const info = here.find((one) => one.name === name);
    if (!info) return [name];
    return columns
      .filter((column) => !info.columns.includes(column))
      .map((column) => `${name}.${column}`);
  });
  if (missing.length > 0) {
    throw new Error(
      `This CRM is older than the export's: update it first. It has no ${missing.join(", ")}.`,
    );
  }
  const present = Object.entries(
    await ErasureRepository.rowCounts(input.organizationId),
  ).filter(([name]) => !PRESENT_BEFORE_IMPORT.has(name));
  if (present.length > 0 && !input.resume) {
    throw new Error(
      `The organization already holds records here (${present
        .map(([name, count]) => `${name}: ${count}`)
        .join(
          ", ",
        )}). Import only into an empty CRM, or pass --resume to carry on an import that stopped.`,
    );
  }
  await ensureEveryAppOrganization(input.organizationId);
  if (!input.resume)
    await TransferRepository.clearOnboarding(input.organizationId);
  return plan(here);
}

/**
 * Writes the export's users, and answers each one's id on the target: the
 * target's user with the same email, else the id the operator gave for the
 * email (the new gateway's), else the id it had.
 */
async function users(input: {
  users: StoredRow[];
  userIds: Record<string, string>;
}) {
  const emails = input.users.flatMap((one) =>
    typeof one.email === "string" ? [one.email] : [],
  );
  const existing = await TransferRepository.usersByEmail(emails);
  const ids: Record<string, string> = {};
  const toWrite: StoredRow[] = [];
  const columns = TransferRepository.userTable().columns;
  for (const one of input.users) {
    const id = String(one.id);
    const email = String(one.email);
    const found = existing.get(email);
    ids[id] = found ?? input.userIds[email] ?? id;
    if (!found) {
      toWrite.push(
        Object.fromEntries(
          Object.entries({ ...one, id: ids[id] }).filter(([column]) =>
            columns.includes(column),
          ),
        ),
      );
    }
  }
  await TransferRepository.insertRows("user", toWrite);
  return { users: ids };
}

type RowsInput = {
  organizationId: string;
  from: string;
  table: string;
  rows: StoredRow[];
  users: Record<string, string>;
};

const moved = (input: RowsInput, info: TableInfo) =>
  input.rows.map((row) =>
    moveRow(info, row, {
      from: input.from,
      to: input.organizationId,
      users: input.users,
    }),
  );

/** Writes a page of a table, the columns that close a loop left empty. */
async function rows(input: RowsInput) {
  const info = tableNamed(input.table);
  const later = plan(TransferRepository.organizationTables()).deferred[
    info.name
  ];
  const rowsToWrite = moved(input, info).map((row) =>
    later
      ? Object.fromEntries(
          Object.entries(row).map(([column, value]) => [
            column,
            later.includes(column) ? null : value,
          ]),
        )
      : row,
  );
  await TransferRepository.insertRows(info.name, rowsToWrite);
  return { written: rowsToWrite.length };
}

/** Sets the columns `rows` left empty, once every table is in. */
async function patch(input: RowsInput) {
  const info = tableNamed(input.table);
  const later =
    plan(TransferRepository.organizationTables()).deferred[info.name] ?? [];
  const patches = moved(input, info).map((row) =>
    Object.fromEntries(
      Object.entries(row).filter(
        ([column]) => column === "id" || later.includes(column),
      ),
    ),
  );
  await TransferRepository.patchRows(info.name, input.organizationId, patches);
  return { patched: patches.length };
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Writes one R2 object under the organization's prefix. */
async function object(input: {
  organizationId: string;
  key: string;
  contentType: string | null;
  base64: string;
}) {
  const ours = [
    `${input.organizationId}/`,
    `builder-attachments/${input.organizationId}/`,
  ];
  if (!ours.some((prefix) => input.key.startsWith(prefix))) {
    throw new Error("An object must be under the organization's prefix.");
  }
  const r2: R2Bucket | null = Reflect.get(env, "R2") ?? null;
  if (!r2) throw new Error("This CRM has no R2 bucket bound.");
  await r2.put(input.key, fromBase64(input.base64), {
    httpMetadata: input.contentType
      ? { contentType: input.contentType }
      : undefined,
  });
  return { key: input.key };
}

/** What the target holds of the organization now, to check against the export. */
async function finish(organizationId: string) {
  return { rows: await ErasureRepository.rowCounts(organizationId) };
}

export const OrganizationImportService = {
  begin,
  users,
  rows,
  patch,
  object,
  finish,
};
