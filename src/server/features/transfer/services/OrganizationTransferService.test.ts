import { beforeEach, describe, expect, it, vi } from "vitest";

// Moving an organization from one deployment to another, as the operator's
// script does it: everything of the organization arrives under the target's
// organization and people, and nothing of another organization leaves.
const { deployments, current } = await vi.hoisted(async () => {
  const { createSqliteTestDb } = await import("@/server/testing/testDb");
  const deployment = async () => ({
    database: await createSqliteTestDb(),
    objects: new Map<string, { bytes: Uint8Array; type?: string }>(),
  });
  return {
    deployments: { source: await deployment(), target: await deployment() },
    current: { name: "source" as "source" | "target" },
  };
});
const here = () => deployments[current.name];

vi.mock("cloudflare:workers", () => ({
  env: {
    get R2() {
      const { objects } = here();
      return {
        list: async ({ prefix }: { prefix: string }) => ({
          objects: [...objects.keys()]
            .filter((key) => key.startsWith(prefix))
            .map((key) => ({ key, size: objects.get(key)?.bytes.length })),
          truncated: false,
        }),
        get: async (key: string) => {
          const found = objects.get(key);
          return found
            ? {
                httpMetadata: { contentType: found.type },
                arrayBuffer: async () => found.bytes.buffer,
              }
            : null;
        },
        put: async (
          key: string,
          bytes: Uint8Array,
          options?: { httpMetadata?: { contentType?: string } },
        ) => {
          objects.set(key, { bytes, type: options?.httpMetadata?.contentType });
        },
      };
    },
  },
}));
vi.mock("@/db", () => ({
  get db() {
    return here().database.db;
  },
}));
vi.mock("@/db/runBatch", () => ({
  runBatch: (
    ...args: Parameters<typeof deployments.source.database.runBatch>
  ) => here().database.runBatch(...args),
}));

import type { StoredRow } from "@/shared/transfer";
import { moveObjectKey } from "@/shared/transfer";
import { OrganizationExportService } from "./OrganizationExportService";
import { OrganizationImportService } from "./OrganizationImportService";

/** What the script does: read everything out of the source... */
async function exportOrganization(organizationId: string) {
  current.name = "source";
  const manifest = await OrganizationExportService.manifest(organizationId);
  const rows: Record<string, StoredRow[]> = {};
  for (const table of Object.keys(manifest.tables)) {
    let after: number | null = null;
    rows[table] = [];
    do {
      const page = await OrganizationExportService.rows(
        organizationId,
        table,
        after,
      );
      rows[table].push(...page.rows);
      after = page.next;
    } while (after !== null);
  }
  const { users } = await OrganizationExportService.users(organizationId);
  const objects = [];
  let cursor: string | null = null;
  do {
    const page = await OrganizationExportService.objects(
      organizationId,
      cursor,
    );
    for (const { key } of page.objects) {
      objects.push(await OrganizationExportService.object(organizationId, key));
    }
    cursor = page.cursor;
  } while (cursor !== null);
  return { manifest, rows, users, objects };
}

/** ...and write it into the target. */
async function importOrganization(
  exported: Awaited<ReturnType<typeof exportOrganization>>,
  organizationId: string,
  options: { resume?: boolean; userIds?: Record<string, string> } = {},
) {
  current.name = "target";
  const from = exported.manifest.organizationId;
  const plan = await OrganizationImportService.begin({
    organizationId,
    tables: Object.fromEntries(
      Object.entries(exported.manifest.tables).map(([name, { columns }]) => [
        name,
        columns,
      ]),
    ),
    resume: options.resume ?? false,
  });
  const { users } = await OrganizationImportService.users({
    users: exported.users,
    userIds: options.userIds ?? {},
  });
  const move = { organizationId, from, users };
  for (const table of plan.order) {
    await OrganizationImportService.rows({
      ...move,
      table,
      rows: exported.rows[table] ?? [],
    });
  }
  for (const table of Object.keys(plan.deferred)) {
    await OrganizationImportService.patch({
      ...move,
      table,
      rows: exported.rows[table] ?? [],
    });
  }
  for (const object of exported.objects) {
    await OrganizationImportService.object({
      organizationId,
      key: moveObjectKey(object.key, from, organizationId),
      contentType: object.contentType,
      base64: object.base64,
    });
  }
  return { ...(await OrganizationImportService.finish(organizationId)), plan };
}

const source = deployments.source.database;
const target = deployments.target.database;

describe("moving an organization", () => {
  beforeEach(async () => {
    for (const { database, objects } of Object.values(deployments)) {
      objects.clear();
      await database.exec(`DELETE FROM organization; DELETE FROM "user";`);
    }
    await source.seedTwoOrganizations();
    await source.exec(`
      INSERT INTO "user" (id, name, email) VALUES ('user_gone', 'Gone', 'gone@a.test');
      INSERT INTO company (id, organization_id, name, logo_url, owner_id) VALUES
        ('co_a', 'org_a', 'Acme', '/api/images/org_a/logo-1.png', 'user_gone'),
        ('co_b', 'org_b', 'Other', NULL, NULL);
      INSERT INTO contact (id, organization_id, first_name, email, company_id) VALUES
        ('p_a', 'org_a', 'Jane', 'jane@acme.test', 'co_a');
      UPDATE company SET primary_contact_id = 'p_a' WHERE id = 'co_a';
      INSERT INTO deal (id, organization_id, name, company_id, owner_id) VALUES
        ('d_a', 'org_a', 'Pilot', 'co_a', 'user_a');
      INSERT INTO deal_contact (deal_id, contact_id, organization_id) VALUES ('d_a', 'p_a', 'org_a');
      INSERT INTO workspace (organization_id, name) VALUES ('org_a', 'Acme Inc');
      INSERT INTO mailbox_connection (id, organization_id, user_id, provider, account_email, scopes)
        VALUES ('mc_a', 'org_a', 'user_a', 'google', 'ana@a.test', 'gmail');
    `);
    deployments.source.objects.set("org_a/logo-1.png", {
      bytes: new Uint8Array([1, 2, 3]),
      type: "image/png",
    });
    deployments.source.objects.set("org_b/logo-2.png", {
      bytes: new Uint8Array([9]),
    });
    // The business's own copy: its owner has opened it once, under the new
    // gateway's ids, and named the workspace during onboarding.
    await target.exec(`
      INSERT INTO "user" (id, name, email) VALUES ('ana_new', 'ana', 'ana@a.test');
      INSERT INTO organization (id, name, slug, created_at) VALUES ('org_new', 'New', 'new', 0);
      INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m_new', 'org_new', 'ana_new', 'owner', 0);
      INSERT INTO workspace (organization_id, name) VALUES ('org_new', 'Placeholder');
    `);
  });

  it("carries every row and object onto the target's organization and people", async () => {
    const exported = await exportOrganization("org_a");
    expect(exported.manifest.tables.company?.rows).toBe(1);
    expect(exported.manifest.skipped.mailbox_connection?.rows).toBe(1);
    expect(exported.users.map((one) => one.id)).toEqual([
      "user_a",
      "user_gone",
    ]);
    expect(exported.objects.map((one) => one.key)).toEqual([
      "org_a/logo-1.png",
    ]);

    const { rows, plan } = await importOrganization(exported, "org_new", {
      userIds: { "gone@a.test": "gone_new" },
    });

    // Only the loop between companies and contacts waits for a second pass.
    expect(Object.values(plan.deferred)).toHaveLength(1);
    expect(["company", "contact"]).toContain(Object.keys(plan.deferred)[0]);

    expect(rows).toMatchObject({
      company: 1,
      contact: 1,
      deal: 1,
      deal_contact: 1,
      workspace: 1,
      member: 1,
    });
    expect(rows).not.toHaveProperty("mailbox_connection");
    expect(
      await target.rows(
        `SELECT id, organization_id, logo_url, owner_id, primary_contact_id FROM company`,
      ),
    ).toEqual([
      {
        id: "co_a",
        organization_id: "org_new",
        logo_url: "/api/images/org_new/logo-1.png",
        owner_id: "gone_new",
        primary_contact_id: "p_a",
      },
    ]);
    expect(await target.rows(`SELECT owner_id FROM deal`)).toEqual([
      { owner_id: "ana_new" },
    ]);
    expect(await target.rows(`SELECT name FROM workspace`)).toEqual([
      { name: "Acme Inc" },
    ]);
    expect(
      await target.rows(`SELECT id, email FROM "user" ORDER BY id`),
    ).toEqual([
      { id: "ana_new", email: "ana@a.test" },
      { id: "gone_new", email: "gone@a.test" },
    ]);
    expect([...deployments.target.objects.keys()]).toEqual([
      "org_new/logo-1.png",
    ]);
    expect(deployments.target.objects.get("org_new/logo-1.png")).toMatchObject({
      type: "image/png",
    });
  });

  it("refuses a target that already holds records, unless resuming", async () => {
    const exported = await exportOrganization("org_a");
    await importOrganization(exported, "org_new");
    await expect(importOrganization(exported, "org_new")).rejects.toThrow(
      /already holds records/,
    );
    const { rows } = await importOrganization(exported, "org_new", {
      resume: true,
    });
    expect(rows).toMatchObject({ company: 1, deal: 1 });
  });
});
