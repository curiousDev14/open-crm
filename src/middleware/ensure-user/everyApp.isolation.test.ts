import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Tenancy end to end, as a shared deploy runs it on a hosted gateway: one
// Worker for every organization (EVERYAPP_SHARED, no EVERY_APP_ORG_ID), so
// the only thing that keeps one organization's records from another is the
// organization in each request's signed token. Each request here is a real
// gateway token, verified by the SDK as a deployed Worker does (no dev
// opt-in), and every read and write goes through the services with the
// organization that token resolves to. Per-table isolation is the
// repositories' own tests (seedTwoOrganizations); this covers the path from
// the token to them.
const { database, workerEnv } = await vi.hoisted(async () => {
  const { createSqliteTestDb } = await import("@/server/testing/testDb");
  return {
    database: await createSqliteTestDb(),
    workerEnv: {} as Record<string, string | undefined>,
  };
});
vi.mock("cloudflare:workers", () => ({ env: workerEnv }));
vi.mock("@/db", () => ({ db: database.db }));
vi.mock("@/db/runBatch", () => database.runBatchModule);

import { IDENTITY_HEADER, mintIdentityJwt } from "@every-app/sdk/internal";
import { decodeJwt, exportPKCS8, exportSPKI, generateKeyPair } from "jose";
import { CompanyService } from "@/server/features/companies/services/CompanyService";
import { ContactService } from "@/server/features/contacts/services/ContactService";
import { DealService } from "@/server/features/deals/services/DealService";
import { companyListSchema } from "@/types/schemas/companies";
import { contactListSchema } from "@/types/schemas/contacts";
import { dealListSchema } from "@/types/schemas/deals";
import { resolveEveryAppContext } from "./everyApp";

const ISSUER = "https://gateway.test";
const AUDIENCE = "every-everyapp-crm";

const ANA = { id: "user_a", email: "ana@a.test", orgId: "org_a" };
const BO = { id: "user_b", email: "bo@b.test", orgId: "org_b" };

let gatewayKey: string;
let strangerKey: string;

async function privateKey(): Promise<{
  privatePem: string;
  publicPem: string;
}> {
  const pair = await generateKeyPair("RS256", { extractable: true });
  return {
    privatePem: await exportPKCS8(pair.privateKey),
    publicPem: await exportSPKI(pair.publicKey),
  };
}

/** The headers the gateway forwards for `person`, signed with `key`. */
async function signedIn(
  person: { id: string; email: string; orgId: string },
  { key = gatewayKey, audience = AUDIENCE } = {},
): Promise<Headers> {
  const token = await mintIdentityJwt(key, {
    subject: {
      sub: person.id,
      email: person.email,
      orgId: person.orgId,
      orgRole: "owner",
    },
    audience,
    issuer: ISSUER,
  });
  return new Headers({ [IDENTITY_HEADER]: token });
}

/** The organization a request's token opens. */
async function organizationOf(headers: Headers): Promise<string> {
  return (await resolveEveryAppContext(headers)).organizationId;
}

beforeAll(async () => {
  const gateway = await privateKey();
  gatewayKey = gateway.privatePem;
  strangerKey = (await privateKey()).privatePem;
  Object.assign(workerEnv, {
    EVERYAPP_AUDIENCE: AUDIENCE,
    EVERYAPP_IDENTITY_ISSUER: ISSUER,
    EVERYAPP_IDENTITY_PUBLIC_KEYS: JSON.stringify([gateway.publicPem]),
  });
});

beforeEach(async () => {
  workerEnv.EVERYAPP_SHARED = "1";
  workerEnv.EVERY_APP_ORG_ID = undefined;
  await database.exec(
    `DELETE FROM deal_contact; DELETE FROM activity; DELETE FROM deal; DELETE FROM contact; DELETE FROM company; DELETE FROM workspace; DELETE FROM member; DELETE FROM organization; DELETE FROM "user";`,
  );
});

describe("a shared CRM, one Worker for every organization", () => {
  it("never lets one organization's token read or change another's records", async () => {
    // Ana's organization fills its CRM through its own token.
    const a = await organizationOf(await signedIn(ANA));
    expect(a).toBe("org_a");
    const acme = await CompanyService.createCompany(a, {
      name: "Acme",
      domain: "acme.com",
    });
    const wile = await ContactService.createContact(a, {
      firstName: "Wile",
      email: "wile@acme.com",
      companyId: acme.id,
    });
    const deal = await DealService.createDeal(a, {
      name: "Rockets",
      companyId: acme.id,
      ownerId: ANA.id,
      amount: 5000,
    });

    // Bo's token opens Bo's organization, and only that.
    const b = await organizationOf(await signedIn(BO));
    expect(b).toBe("org_b");

    // Lists and searches show nothing of Ana's.
    const companies = await CompanyService.listCompanies(
      b,
      companyListSchema.parse({ q: "Acme" }),
    );
    expect(companies.rows).toEqual([]);
    const contacts = await ContactService.listContacts(
      b,
      contactListSchema.parse({}),
    );
    expect(contacts.rows).toEqual([]);
    const deals = await DealService.listDeals(b, dealListSchema.parse({}));
    expect(deals.rows).toEqual([]);

    // Ana's ids, sent from Bo's session, name nothing: not to read, change,
    // archive or delete.
    const notFound = { code: "NOT_FOUND" };
    await expect(CompanyService.getCompany(b, acme.id)).rejects.toMatchObject(
      notFound,
    );
    await expect(ContactService.getContact(b, wile.id)).rejects.toMatchObject(
      notFound,
    );
    await expect(DealService.getDeal(b, deal.id)).rejects.toMatchObject(
      notFound,
    );
    await expect(
      CompanyService.updateCompany(b, { id: acme.id, name: "Mine now" }),
    ).rejects.toMatchObject(notFound);
    await expect(
      ContactService.updateContact(b, { id: wile.id, firstName: "Mine" }),
    ).rejects.toMatchObject(notFound);
    await expect(
      DealService.updateDeal(b, { id: deal.id, amount: 1 }),
    ).rejects.toMatchObject(notFound);
    await expect(
      CompanyService.archiveCompany(b, acme.id),
    ).rejects.toMatchObject(notFound);
    await expect(DealService.purgeDeal(b, deal.id)).rejects.toMatchObject(
      notFound,
    );
    // Nor can Bo hang a record of his own on Ana's company.
    await expect(
      DealService.createDeal(b, {
        name: "Poached",
        companyId: acme.id,
        ownerId: BO.id,
      }),
    ).rejects.toMatchObject(notFound);

    // Ana's records are as she left them.
    await expect(CompanyService.getCompany(a, acme.id)).resolves.toMatchObject({
      name: "Acme",
      archivedAt: null,
    });
    await expect(ContactService.getContact(a, wile.id)).resolves.toMatchObject({
      firstName: "Wile",
    });
    await expect(DealService.getDeal(a, deal.id)).resolves.toMatchObject({
      name: "Rockets",
      amount: 5000,
    });
    expect(await database.rows("SELECT organization_id FROM company")).toEqual([
      { organization_id: "org_a" },
    ]);
  });

  it("takes the organization only from a token the gateway signed for this Worker", async () => {
    // Another key: a token anyone could mint.
    await expect(
      resolveEveryAppContext(await signedIn(BO, { key: strangerKey })),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    // The gateway's key, minted for another app's Worker.
    await expect(
      resolveEveryAppContext(
        await signedIn(BO, { audience: "every-everyapp-other" }),
      ),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    // Ana's token with its organization rewritten to Bo's: the signature no
    // longer holds.
    const token = (await signedIn(ANA)).get(IDENTITY_HEADER) ?? "";
    const [header, , signature] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...decodeJwt(token), org_id: BO.orgId }),
    ).toString("base64url");
    await expect(
      resolveEveryAppContext(
        new Headers({
          [IDENTITY_HEADER]: `${header}.${forged}.${signature}`,
        }),
      ),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    // No token at all.
    await expect(resolveEveryAppContext(new Headers())).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("serves only the pinned organization on an organization's own deploy", async () => {
    workerEnv.EVERYAPP_SHARED = undefined;
    workerEnv.EVERY_APP_ORG_ID = "org_a";

    await expect(organizationOf(await signedIn(ANA))).resolves.toBe("org_a");
    await expect(
      resolveEveryAppContext(await signedIn(BO)),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("serves nobody when deployed neither pinned nor shared", async () => {
    workerEnv.EVERYAPP_SHARED = undefined;

    await expect(
      resolveEveryAppContext(await signedIn(ANA)),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
});
