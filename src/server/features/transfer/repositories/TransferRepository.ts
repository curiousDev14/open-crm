import {
  eq,
  getTableColumns,
  getTableName,
  inArray,
  sql,
  type Column,
  type SQL,
} from "drizzle-orm";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { sortBy } from "remeda";
import { db } from "@/db";
import { runBatch } from "@/db/runBatch";
import * as schema from "@/db/schema";
import { user, workspace, workspaceProfile } from "@/db/schema";
import { idChunks } from "@/server/features/records/recordRules";
import type { StoredRow } from "@/shared/transfer";

// The database side of moving one organization between deployments
// (OrganizationExportService, OrganizationImportService). It works on rows as
// the database stores them, column by column, so nothing is lost to the
// app's types: every table with an `organization_id`, found in the schema
// itself, as the erasure finds them.

/** Tables that hold no data of the organization's own, left out of a move. */
export const SKIPPED_TABLES: Record<string, string> = {
  oauth_state: "a sign-in in progress",
  slack_oauth_state: "a sign-in in progress",
  // The mailbox connections are the gateway's, and the target gateway has
  // none of them: members connect again there.
  mailbox_connection: "members connect their mailboxes again",
  mailbox_sync: "members connect their mailboxes again",
  // Tokens for the shared service's Slack app, which the copy is not.
  slack_connection: "Slack is connected again",
};

export type TableInfo = {
  name: string;
  table: SQLiteTable;
  columns: string[];
  nullable: Set<string>;
  /** Each column that references another table, and that table's name. */
  references: { column: string; table: string }[];
  /** The `id` column, where the table has one. */
  hasId: boolean;
};

function describe(table: SQLiteTable): TableInfo {
  const columns: Column[] = Object.values(getTableColumns(table));
  return {
    name: getTableName(table),
    table,
    columns: columns.map((column) => column.name),
    nullable: new Set(
      columns.filter((column) => !column.notNull).map((column) => column.name),
    ),
    references: getTableConfig(table).foreignKeys.flatMap((foreignKey) => {
      const reference = foreignKey.reference();
      return reference.columns.map((column) => ({
        column: column.name,
        table: getTableName(reference.foreignTable),
      }));
    }),
    hasId: columns.some((column) => column.name === "id"),
  };
}

function isTable(value: unknown): value is SQLiteTable {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- probing the schema barrel's exports
    getTableName(value as SQLiteTable);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
    return getTableColumns(value as SQLiteTable) !== undefined;
  } catch {
    return false;
  }
}

/** Every table the move carries: those with an `organization_id`, less the skipped. */
function organizationTables(): TableInfo[] {
  const tables = Object.values(schema)
    .filter(isTable)
    .map(describe)
    .filter(
      (info) =>
        info.columns.includes("organization_id") &&
        !(info.name in SKIPPED_TABLES),
    );
  return sortBy(tables, (info) => info.name);
}

const identifiers = (names: string[]) =>
  sql.join(
    names.map((name) => sql.identifier(name)),
    sql`, `,
  );

/** A page of the organization's rows of one table, in rowid order. */
async function readRows(
  info: TableInfo,
  organizationId: string,
  after: number | null,
  limit: number,
): Promise<{ rows: StoredRow[]; next: number | null }> {
  const read: (StoredRow & { __rowid: number })[] = await db.all(sql`
    SELECT rowid AS "__rowid", ${identifiers(info.columns)}
    FROM ${sql.identifier(info.name)}
    WHERE "organization_id" = ${organizationId} AND rowid > ${after ?? -1}
    ORDER BY rowid
    LIMIT ${limit}`);
  const rows = read.map(({ __rowid: _rowid, ...row }) => row);
  const last = read.at(-1);
  return { rows, next: read.length === limit && last ? last.__rowid : null };
}

/**
 * Every user the organization's rows name: its members, and the owners,
 * authors and deciders of its records (who may have left).
 */
async function referencedUsers(organizationId: string): Promise<StoredRow[]> {
  const ids = new Set<string>();
  for (const info of organizationTables()) {
    for (const { column } of info.references.filter(
      (reference) => reference.table === "user",
    )) {
      const values: { id: string | null }[] = await db.all(sql`
        SELECT DISTINCT ${sql.identifier(column)} AS "id"
        FROM ${sql.identifier(info.name)}
        WHERE "organization_id" = ${organizationId}`);
      for (const { id } of values) if (id) ids.add(id);
    }
  }
  const columns = describe(user).columns;
  const users: StoredRow[] = [];
  for (const chunk of idChunks([...ids])) {
    users.push(
      ...(await db.all<StoredRow>(sql`
        SELECT ${identifiers(columns)} FROM "user"
        WHERE "id" IN (${sql.join(
          chunk.map((id) => sql`${id}`),
          sql`, `,
        )})
        ORDER BY "id"`)),
    );
  }
  return users;
}

/** The target's users that hold these emails, by email. */
async function usersByEmail(emails: string[]) {
  const found = new Map<string, string>();
  for (const chunk of idChunks(emails)) {
    for (const row of await db
      .select({ id: user.id, email: user.email })
      .from(user)
      .where(inArray(user.email, chunk))) {
      found.set(row.email, row.id);
    }
  }
  return found;
}

// D1 binds at most 100 values to a statement.
const MAX_BOUND_VALUES = 100;

/**
 * Writes rows as they are, as many to a statement as D1 binds. A row already
 * there (the same import run again) is left as it is, so every write can be
 * repeated, and none needs to be atomic with another: statements run one by
 * one, since Drizzle can't batch raw SQL that binds values.
 */
async function insertRows(name: string, rows: StoredRow[]) {
  const first = rows[0];
  if (!first) return;
  const columns = Object.keys(first);
  const perStatement = Math.max(
    1,
    Math.floor(MAX_BOUND_VALUES / columns.length),
  );
  for (let i = 0; i < rows.length; i += perStatement) {
    const values = rows.slice(i, i + perStatement).map(
      (row) =>
        sql`(${sql.join(
          columns.map((column) => sql`${row[column] ?? null}`),
          sql`, `,
        )})`,
    );
    await db.run(sql`
      INSERT INTO ${sql.identifier(name)} (${identifiers(columns)})
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT DO NOTHING`);
  }
}

/** Sets the given columns of rows already written, found by `id`. */
async function patchRows(
  name: string,
  organizationId: string,
  rows: StoredRow[],
) {
  for (const { id, ...values } of rows) {
    const assignments: SQL[] = Object.entries(values).map(
      ([column, value]) => sql`${sql.identifier(column)} = ${value ?? null}`,
    );
    if (assignments.length === 0) continue;
    await db.run(sql`
      UPDATE ${sql.identifier(name)} SET ${sql.join(assignments, sql`, `)}
      WHERE "id" = ${id ?? null} AND "organization_id" = ${organizationId}`);
  }
}

/**
 * Clears what onboarding the empty target wrote (its name and website, its
 * profile), so the organization's own take their place.
 */
async function clearOnboarding(organizationId: string) {
  await runBatch((tx) => [
    tx.delete(workspace).where(eq(workspace.organizationId, organizationId)),
    tx
      .delete(workspaceProfile)
      .where(eq(workspaceProfile.organizationId, organizationId)),
  ]);
}

export const TransferRepository = {
  organizationTables,
  userTable: () => describe(user),
  readRows,
  referencedUsers,
  usersByEmail,
  insertRows,
  patchRows,
  clearOnboarding,
};
