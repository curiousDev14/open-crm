/**
 * Moves one organization from one CRM deployment to another: the shared
 * service to a business's own copy, say. It reads the organization out of the
 * source Worker to a folder, then writes that folder into the target Worker
 * (src/server/features/transfer). See
 * docs/maintainers/runbooks/move-organization.md before running it.
 *
 * Export, from the deployment the organization leaves (read only):
 *   node --env-file=<source env> scripts/transfer-organization.ts export \
 *     --organization <id> --out <folder>
 *
 * Import, into the deployment it moves to:
 *   node --env-file=<target env> scripts/transfer-organization.ts import \
 *     --from <folder> --organization <target organization id> \
 *     [--users <file>] [--resume]
 *
 * Each env file holds CRM_URL (that CRM's origin) and TRANSFER_SECRET (the
 * value set on that Worker for the move). Node 22.18 or later runs this
 * TypeScript as is.
 */
import { Buffer } from "node:buffer";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { signErasureRequest } from "../src/shared/erasure.ts";
import {
  EXPORT_PATH,
  IMPORT_PATH,
  TRANSFER_FORMAT,
  moveObjectKey,
  type ExportRequest,
  type ImportRequest,
  type StoredRow,
} from "../src/shared/transfer.ts";

type Manifest = {
  format: number;
  organizationId: string;
  exists: boolean;
  exportedAt: string;
  tables: Record<string, { columns: string[]; rows: number }>;
  userColumns: string[];
  skipped: Record<string, { rows: number; why: string }>;
  users?: number;
  objects?: { key: string; contentType: string | null; size: number }[];
};

// Rows per import request, and the most bytes one carries.
const ROWS_PER_REQUEST = 200;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value.trim() : undefined;
}

function requiredOption(name: string, why: string): string {
  const value = option(name);
  if (!value) throw new Error(`Pass --${name} ${why}.`);
  return value;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required (see the runbook).`);
  return value;
}

function endpoint(path: string): URL {
  const url = new URL(path, required("CRM_URL"));
  const local =
    url.hostname === "localhost" || url.hostname.endsWith(".localhost");
  if (url.protocol !== "https:" && !local) {
    throw new Error("CRM_URL must use https.");
  }
  return url;
}

async function call<Result>(
  path: string,
  request: ExportRequest | ImportRequest,
): Promise<Result> {
  const body = JSON.stringify(request);
  for (let attempt = 1; ; attempt += 1) {
    const timestamp = String(Date.now());
    let response: Response;
    try {
      response = await fetch(endpoint(path), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-transfer-timestamp": timestamp,
          "x-transfer-signature": await signErasureRequest(
            required("TRANSFER_SECRET"),
            timestamp,
            body,
          ),
        },
        body,
      });
    } catch (error) {
      if (attempt < 4) {
        await new Promise((done) => setTimeout(done, 1000 * 2 ** attempt));
        continue;
      }
      throw error;
    }
    const text = await response.text();
    if (response.status === 404) {
      throw new Error(
        "The Worker has no TRANSFER_SECRET set (or CRM_URL is wrong).",
      );
    }
    // A Worker that ran out of time or was busy: the step can be repeated.
    if (response.status >= 502 && attempt < 4) {
      await new Promise((done) => setTimeout(done, 1000 * 2 ** attempt));
      continue;
    }
    if (!response.ok) {
      throw new Error(
        `The ${request.step} step failed (${response.status}): ${text}`,
      );
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the Worker's own answer (transferRoute.ts)
    return (JSON.parse(text) as { result: Result }).result;
  }
}

/** Where an object's bytes go in the folder, refusing a key that leaves it. */
function objectPath(folder: string, key: string): string {
  const root = resolve(folder, "objects");
  const path = resolve(root, ...key.split("/"));
  if (!path.startsWith(root + sep)) throw new Error(`Unsafe key ${key}`);
  return path;
}

function readLines(path: string): StoredRow[] {
  if (!existsSync(path)) return [];
  return (
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by the export above
      .map((line) => JSON.parse(line) as StoredRow)
  );
}

async function exportOrganization() {
  const organizationId = requiredOption("organization", "<id>");
  const folder = requiredOption("out", "<folder> to write the export to");
  if (existsSync(folder) && readdirSync(folder).length > 0) {
    throw new Error(`${folder} is not empty: export into a new folder.`);
  }
  mkdirSync(join(folder, "rows"), { recursive: true });
  const exportCall = <Result>(request: ExportRequest) =>
    call<Result>(EXPORT_PATH, request);

  const manifest = await exportCall<Manifest>({
    organizationId,
    step: "manifest",
  });
  if (!manifest.exists) {
    throw new Error(`This CRM has no organization ${organizationId}.`);
  }
  for (const [table, { rows }] of Object.entries(manifest.tables)) {
    if (rows === 0) continue;
    let after: number | null = null;
    let written = 0;
    do {
      const page: { rows: StoredRow[]; next: number | null } = await exportCall(
        { organizationId, step: "rows", table, after },
      );
      appendFileSync(
        join(folder, "rows", `${table}.jsonl`),
        page.rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
      );
      written += page.rows.length;
      after = page.next;
    } while (after !== null);
    console.error(`${table}: ${written} rows`);
  }

  const { users } = await exportCall<{ users: StoredRow[] }>({
    organizationId,
    step: "users",
  });
  writeFileSync(
    join(folder, "users.jsonl"),
    users.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );
  console.error(`users: ${users.length}`);

  const objects: NonNullable<Manifest["objects"]> = [];
  let cursor: string | null = null;
  do {
    const page: {
      objects: { key: string; size: number }[];
      cursor: string | null;
    } = await exportCall({ organizationId, step: "objects", cursor });
    for (const { key, size } of page.objects) {
      const object = await exportCall<{
        contentType: string | null;
        base64: string;
      }>({ organizationId, step: "object", key });
      const path = objectPath(folder, key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(object.base64, "base64"));
      objects.push({ key, contentType: object.contentType, size });
    }
    cursor = page.cursor;
  } while (cursor !== null);
  console.error(`objects: ${objects.length}`);

  // Written last: a folder with a manifest is a finished export.
  writeFileSync(
    join(folder, "manifest.json"),
    JSON.stringify({ ...manifest, users: users.length, objects }, null, 2),
  );
  console.log(
    JSON.stringify(
      {
        exported: organizationId,
        folder,
        rows: Object.fromEntries(
          Object.entries(manifest.tables)
            .filter(([, { rows }]) => rows > 0)
            .map(([table, { rows }]) => [table, rows]),
        ),
        users: users.length,
        objects: objects.length,
        notCarried: manifest.skipped,
      },
      null,
      2,
    ),
  );
}

/**
 * The operator's emails to the new gateway's user ids: `{ email: id }`, or
 * what `everyapp workspace users --json` prints (objects with `id` and
 * `email`, as a list or under `members`).
 */
function readUserIds(path: string | undefined): Record<string, string> {
  if (!path) return {};
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && "members" in parsed
      ? parsed.members
      : null;
  if (Array.isArray(list)) {
    const ids: Record<string, string> = {};
    for (const entry of list as unknown[]) {
      if (!entry || typeof entry !== "object") continue;
      const email: unknown = Reflect.get(entry, "email");
      const id: unknown =
        Reflect.get(entry, "id") ?? Reflect.get(entry, "userId");
      if (typeof email === "string" && typeof id === "string") {
        ids[email] = id;
      }
    }
    return ids;
  }
  if (parsed && typeof parsed === "object") {
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  }
  throw new Error(`${path} holds no emails and user ids.`);
}

/** Rows in requests of at most ROWS_PER_REQUEST and MAX_REQUEST_BYTES. */
function* pages(rows: StoredRow[]): Generator<StoredRow[]> {
  let page: StoredRow[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = JSON.stringify(row).length;
    if (
      page.length > 0 &&
      (page.length >= ROWS_PER_REQUEST || bytes + size > MAX_REQUEST_BYTES)
    ) {
      yield page;
      page = [];
      bytes = 0;
    }
    page.push(row);
    bytes += size;
  }
  if (page.length > 0) yield page;
}

async function importOrganization() {
  const folder = requiredOption("from", "<folder> the export wrote");
  const organizationId = requiredOption(
    "organization",
    "<id>: the target CRM's organization (its EVERY_APP_ORG_ID)",
  );
  const resume = process.argv.includes("--resume");
  const manifestPath = join(folder, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`${folder} holds no finished export (no manifest.json).`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by the export above
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  if (manifest.format !== TRANSFER_FORMAT) {
    throw new Error(
      `The export is format ${manifest.format}; this script reads ${TRANSFER_FORMAT}.`,
    );
  }
  const from = manifest.organizationId;
  const importCall = <Result>(request: ImportRequest) =>
    call<Result>(IMPORT_PATH, request);

  const plan = await importCall<{
    order: string[];
    deferred: Record<string, string[]>;
  }>({
    organizationId,
    step: "begin",
    tables: Object.fromEntries(
      Object.entries(manifest.tables)
        .filter(([, { rows }]) => rows > 0)
        .map(([table, { columns }]) => [table, columns]),
    ),
    resume,
  });

  const { users } = await importCall<{ users: Record<string, string> }>({
    organizationId,
    step: "users",
    users: readLines(join(folder, "users.jsonl")),
    userIds: readUserIds(option("users")),
  });
  const kept = Object.entries(users).filter(([old, now]) => old === now);
  console.error(
    `users: ${Object.keys(users).length}, ${kept.length} kept their old id`,
  );

  const rowsOf = (table: string) =>
    readLines(join(folder, "rows", `${table}.jsonl`));
  for (const table of plan.order) {
    const rows = rowsOf(table);
    if (rows.length === 0) continue;
    for (const page of pages(rows)) {
      await importCall({
        organizationId,
        step: "rows",
        from,
        table,
        rows: page,
        users,
      });
    }
    console.error(`${table}: ${rows.length} rows`);
  }
  for (const table of Object.keys(plan.deferred)) {
    for (const page of pages(rowsOf(table))) {
      await importCall({
        organizationId,
        step: "patch",
        from,
        table,
        rows: page,
        users,
      });
    }
  }

  for (const { key, contentType } of manifest.objects ?? []) {
    await importCall({
      organizationId,
      step: "object",
      key: moveObjectKey(key, from, organizationId),
      contentType,
      base64: readFileSync(objectPath(folder, key)).toString("base64"),
    });
  }
  console.error(`objects: ${manifest.objects?.length ?? 0}`);

  const { rows } = await importCall<{ rows: Record<string, number> }>({
    organizationId,
    step: "finish",
  });
  // The target's members can be more than the export's: those who opened
  // the new CRM first.
  const short = Object.entries(manifest.tables).filter(
    ([table, { rows: exported }]) => (rows[table] ?? 0) < exported,
  );
  if (short.length > 0) {
    console.log(JSON.stringify({ exported: manifest.tables, imported: rows }));
    throw new Error(
      `Verification failed: fewer rows arrived than were exported in ${short
        .map(([table]) => table)
        .join(", ")}. Run the import again with --resume.`,
    );
  }
  console.log(
    JSON.stringify(
      {
        completedAt: new Date().toISOString(),
        from,
        to: organizationId,
        rows,
        users: Object.keys(users).length,
        usersKeptOldId: kept.map(([old]) => old),
        objects: manifest.objects?.length ?? 0,
        notCarried: manifest.skipped,
        manual: [
          "Unset TRANSFER_SECRET on both Workers.",
          "Members connect their mailboxes again (Settings → Connections).",
          "Replace the website tracking snippet with the new CRM's.",
        ],
      },
      null,
      2,
    ),
  );
}

const command = process.argv[2];
(command === "export"
  ? exportOrganization()
  : command === "import"
    ? importOrganization()
    : Promise.reject(
        new Error("Run it with export or import (see the runbook)."),
      )
).catch((error: unknown) => {
  console.error(
    `Transfer failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
