/**
 * KV Seeding Script
 *
 * Outputs wrangler CLI commands to seed KV with initial client configs.
 * Usage:
 *   npx tsx scripts/seed-kv.ts          # outputs remote commands
 *   npx tsx scripts/seed-kv.ts --local  # outputs local dev commands
 */

const isLocal = process.argv.includes("--local");
const localFlag = isLocal ? " --local" : "";
const kvIdNote = isLocal
  ? ""
  : " --namespace-id=<KV_ID>  # Replace with your actual KV namespace ID";

const clients = [
  {
    client_id: "clawdbot",
    name: "Roux / OpenClaw",
    secret: "GENERATE_A_RANDOM_SECRET_HERE",
    phone_number: "+1XXXXXXXXXX", // Fill in after purchasing
    telnyx_messaging_profile_id: "FILL_IN", // Fill in from Telnyx portal
    webhook_callback_url: "https://FILL_IN", // Fill in with Roux's webhook URL
    active: true,
    created_at: new Date().toISOString(),
  },
];

async function hashSecret(secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(secret);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function main() {
  console.log("# SMS Gateway KV Seeding Commands");
  console.log(`# Mode: ${isLocal ? "LOCAL" : "REMOTE"}`);
  console.log("");

  for (const client of clients) {
    const json = JSON.stringify(client);
    const secretHash = await hashSecret(client.secret);

    console.log(`# Client: ${client.name}`);
    console.log(
      `wrangler kv key put${localFlag}${kvIdNote} "client:${client.client_id}" '${json}'`
    );
    console.log(
      `wrangler kv key put${localFlag}${kvIdNote} "phone:${client.phone_number}" '"${client.client_id}"'`
    );
    console.log(
      `wrangler kv key put${localFlag}${kvIdNote} "secret:${secretHash}" '"${client.client_id}"'`
    );
    console.log("");
  }
}

main();
