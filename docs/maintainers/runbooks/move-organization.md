# Moving an organization to its own CRM

`scripts/transfer-organization.ts` copies everything one organization holds in a CRM deployment (every row of it, the people its rows name, and its R2 objects) into another deployment: typically from the shared service to the business's own CRM on its own gateway. It is built like the [erasure](erase-organization.md), and leaves the source as it was: erase the organization there afterwards, once the business has checked its copy.

The work happens in the two Workers, which hold the databases and the R2 buckets. The script calls `POST /internal/export-organization` on the source and `POST /internal/import-organization` on the target (`src/server/features/transfer`), signing each request with `TRANSFER_SECRET`. While that secret is unset on a Worker, both routes there answer 404.

## What moves, and what doesn't

- **Every table with an `organization_id`**, row for row, as the database stores it, except:
  - mailbox connections and their sync state: they are the source gateway's, and members connect again on the new one;
  - the Slack connection: its tokens are the shared service's Slack app;
  - sign-ins in progress.
- **The people its rows name**: its members, and anyone who owns, wrote or decided something in it, even if they have left.
- **Its R2 objects**: logos and photos, and the attachments of retired builder chats.

The target gateway gives the organization and its people new ids, so the import moves every row onto them: `organization_id` becomes the target organization, a column that names a person becomes that person's id on the target, and stored image paths and R2 keys move under the new organization. People are matched by email: to a user the target CRM already has, else to the id you give for the email (below), else they keep the id they had.

## Before you start

1. **The business's own CRM is installed and empty.** Its owner has the gateway and the CRM (`docs/self-hosting.md`), and the target CRM is updated to the same release as the source or newer: the import refuses a CRM missing a column the export has. Opening it once is fine; the import replaces the workspace's onboarding answers. Any other record in it and the import refuses to start.
2. **Invite the team on the new gateway,** so their accounts and ids exist, and save their ids by email:

   ```bash
   pnpm everyapp workspace users --json > users.json
   ```

   The script reads a list of objects with `id` and `email`, the same under `members`, or a plain `{ "email": "id" }` map.

3. **Stop work on the source.** An export is a copy of the moment each page is read, so ask the business to stop using the shared CRM until the move is done.
4. **Set the secret on both Workers,** the same long random value, only for the move:

   ```bash
   pnpm everyapp secret set TRANSFER_SECRET --app crm
   ```

   On the shared service, from its gateway's checkout; on the business's, from theirs.

5. **Write an operator env file per CRM,** untracked:

   ```dotenv
   CRM_URL=https://<crm host>
   TRANSFER_SECRET=...
   ```

You need Node 22.18 or later, which runs the script's TypeScript as is.

## Run

Export from the source, into a new folder. It only reads:

```bash
node --env-file=<source env file> scripts/transfer-organization.ts export \
  --organization <organization id> --out <folder>
```

It prints the rows of every table, the people and the objects it wrote, and what it left out. The folder holds the organization's data in the clear: keep it encrypted and delete it after the move.

Import into the target, under its organization (the gateway's organization id, the target CRM's `EVERY_APP_ORG_ID`):

```bash
node --env-file=<target env file> scripts/transfer-organization.ts import \
  --from <folder> --organization <target organization id> --users users.json
```

It writes the tables parents first, then the objects, then counts what the target holds and fails unless every table has at least the rows the export had. Its final JSON is the receipt. Every write leaves a row already there alone, so after a failure, fix what the error says and run the same import again with `--resume`.

## After

- **Unset the secret on both Workers:** `pnpm everyapp secret unset TRANSFER_SECRET --app crm`.
- **Members connect their mailboxes** again in the new CRM (Settings → Connections).
- **Website tracking:** replace the snippet on the business's site with the new CRM's (Settings → Tracking).
- **Anyone listed under `usersKeptOldId`** had no id on the new gateway. Their records keep their name and email, but if they join the new gateway later, their records won't follow them.
- **Once the business has checked its copy,** erase the organization from the shared service ([runbook](erase-organization.md)).
