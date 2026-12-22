// Creates (or replaces) the "Sync now" page key and prints the link to share.
// Usage: npm run sync-page-link -- https://huckleberry-tadpoles-sync.<your-subdomain>.workers.dev
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const arg = process.argv[2];
let url;
try {
	url = new URL(arg ?? "");
} catch {}
if (!url || url.protocol !== "https:") {
	console.error("Pass your Worker's URL (printed by npm run deploy), for example:\n");
	console.error("  npm run sync-page-link -- https://huckleberry-tadpoles-sync.<your-subdomain>.workers.dev\n");
	process.exit(1);
}

const key = randomBytes(32).toString("hex");
// The key goes to Wrangler on stdin, so it never appears in a process list or shell history.
const result = spawnSync("npx", ["wrangler", "secret", "put", "SYNC_PAGE_TOKEN"], { input: key, stdio: ["pipe", "inherit", "inherit"] });
if (result.status !== 0) {
	console.error("\nCouldn't save the key to Cloudflare. If Wrangler asked you to log in, run `npx wrangler login` and try again.");
	process.exit(result.status ?? 1);
}

console.log(`
Your sync link (anyone with it can run today's sync, so share it privately):

  ${url.origin}/#${key}

Open it on each phone, then add it to the home screen:
  • iPhone: tap Share, then Add to Home Screen.
  • Android: tap ⋮, then Add to Home screen.

Running this again replaces the key; old links stop working.
`);
