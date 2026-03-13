// Extend the auto-generated Env interface with secrets
// These are set via `wrangler secret put` and not in wrangler.jsonc
interface Env {
  TELNYX_API_KEY: string;
  TELNYX_PUBLIC_KEY: string;
}
