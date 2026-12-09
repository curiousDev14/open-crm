// Moving one organization from one CRM deployment to another (the shared
// service to a business's own copy, say): the operator's script
// (scripts/transfer-organization.ts) reads it out of the source Worker and
// writes it into the target's (src/server/features/transfer). Each request
// is signed with TRANSFER_SECRET, set on each Worker only for the move, the
// same way the erasure signs its own (src/shared/erasure.ts). The script runs
// this file as is under Node, so it imports nothing.

export const EXPORT_PATH = "/internal/export-organization";
export const IMPORT_PATH = "/internal/import-organization";

/** The version of the export's layout on disk; the import refuses another. */
export const TRANSFER_FORMAT = 1;

/** A row as the database holds it: column name to stored value. */
export type StoredRow = Record<string, string | number | null>;

export type ExportRequest =
  /** What the organization holds: its tables, their columns and counts. */
  | { organizationId: string; step: "manifest" }
  /** A page of one table's rows, after `after` (a rowid; null to start). */
  | {
      organizationId: string;
      step: "rows";
      table: string;
      after: number | null;
    }
  /** The users the organization's rows name: its members and authors. */
  | { organizationId: string; step: "users" }
  /** A page of the organization's R2 object keys. */
  | { organizationId: string; step: "objects"; cursor: string | null }
  /** One R2 object, base64. */
  | { organizationId: string; step: "object"; key: string };

export type ImportRequest =
  /**
   * Checks the target can take the export, creates the organization, and
   * answers the order to write the tables in.
   */
  | {
      organizationId: string;
      step: "begin";
      tables: Record<string, string[]>;
      /** Carry on an import that stopped: the records already written stay. */
      resume: boolean;
    }
  /**
   * Writes the export's users: each is matched by email to one the target
   * has, else given the id `userIds` names for the email, else kept. Answers
   * the old id to new id of every user.
   */
  | {
      organizationId: string;
      step: "users";
      users: StoredRow[];
      userIds: Record<string, string>;
    }
  /** Writes a page of one table's rows, the source's ids moved to the target's. */
  | {
      organizationId: string;
      step: "rows" | "patch";
      from: string;
      table: string;
      rows: StoredRow[];
      users: Record<string, string>;
    }
  /** Writes one R2 object, its key already under the target organization. */
  | {
      organizationId: string;
      step: "object";
      key: string;
      contentType: string | null;
      base64: string;
    }
  /** What the target now holds of the organization, to check against the export. */
  | { organizationId: string; step: "finish" };

/**
 * An R2 key or stored path of the source organization, moved under the
 * target's: images under `<organization id>/`, builder attachments under
 * `builder-attachments/<organization id>/`.
 */
export function moveObjectKey(key: string, from: string, to: string): string {
  if (key.startsWith(`${from}/`)) return `${to}/${key.slice(from.length + 1)}`;
  const attachments = `builder-attachments/${from}/`;
  if (key.startsWith(attachments)) {
    return `builder-attachments/${to}/${key.slice(attachments.length)}`;
  }
  return key;
}
