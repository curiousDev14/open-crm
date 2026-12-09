// What the Worker reads beyond the bindings `cf workers types` infers from
// cloudflare.config.ts (.cloudflare/types/index.d.ts), all optional.

declare namespace Cloudflare {
  interface Env {
    // Set by `everyapp deploy`: the CRM is pinned to that organization.
    // `everyapp dev` sets its stub organization. Unset on a shared deploy.
    EVERY_APP_ORG_ID?: string;
    // "1" on a shared deploy (`everyapp deploy --shared`, a hosted gateway):
    // one Worker serves every organization, each by its signed token.
    EVERYAPP_SHARED?: string;
    // The gateway's origin, for the sidebar's "Back to Every App".
    GATEWAY_URL?: string;
    // Set only while an operator erases an organization
    // (docs/maintainers/runbooks/erase-organization.md): signs its requests.
    ERASURE_SECRET?: string;
  }
}

interface ImportMetaEnv {
  readonly VITE_SHOW_DEVTOOLS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module "*.md?raw" {
  const content: string;
  export default content;
}
