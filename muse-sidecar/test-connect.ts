// test-connect.ts — diagnostic only (not part of the running bridge).
// Verifies muse-client can load the local pairing credentials and
// connect to the Muse main session. Run: bun test-connect.ts

import { MuseClient } from "muse-client";
import { loadCredentials, saveCredentials, defaultCredentialsDirectory } from "muse-client/credentials";

console.log("creds dir:", defaultCredentialsDirectory());
const creds = await loadCredentials();
console.log("credentials loaded, key names:", Object.keys(creds).sort().join(","));
const client = await MuseClient.connect({
  credentials: creds,
  onCredentials: saveCredentials,
  onWarning: (w) => console.warn("warning:", String(w)),
});
console.log("connected OK, vm id:", (client as any).vm?.id ?? "unknown");
client.close();
console.log("CLOSED-OK");
