import type { SyncResult } from "./sync";

/**
 * The "Sync now" page. The key lives in the link's #fragment, which browsers never send to the
 * server, so it stays out of request URLs and logs. The script reads it and sends it as a Bearer
 * header. If a home-screen shortcut drops the fragment, the page asks for the link once and
 * remembers it on that device.
 */
export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>Daycare sync</title>
<style>
	:root { font-family: system-ui, -apple-system, sans-serif; --accent: #2f6f4f; }
	body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; }
	main { width: 100%; max-width: 420px; text-align: center; }
	h1 { font-size: 1.5rem; margin: 0 0 8px; }
	p { line-height: 1.45; }
	.hint { opacity: 0.7; margin: 0 0 28px; }
	button { width: 100%; font: inherit; font-size: 1.15rem; font-weight: 600; padding: 18px; border: 0; border-radius: 14px; background: var(--accent); color: #fff; cursor: pointer; }
	button:disabled { opacity: 0.6; cursor: progress; }
	input { width: 100%; box-sizing: border-box; font: inherit; padding: 14px; border-radius: 10px; border: 1px solid #8888; margin-bottom: 12px; }
	#status { min-height: 3em; margin-top: 24px; font-size: 1.05rem; }
	#status.error { color: #b3261e; }
	#warning { opacity: 0.75; font-size: 0.95rem; }
	[hidden] { display: none !important; }
	@media (prefers-color-scheme: dark) { #status.error { color: #f2b8b5; } }
</style>
<script src="/app.js" defer></script>
</head>
<body>
<main>
	<h1>Daycare sync</h1>
	<p class="hint">Copies today's Tadpoles report into Huckleberry. Safe to tap more than once.</p>
	<section id="sync" hidden>
		<button id="run" type="button">Sync today</button>
	</section>
	<section id="setup" hidden>
		<p>Paste the sync link you were sent.</p>
		<input id="link" type="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://…">
		<button id="save" type="button">Save</button>
	</section>
	<p id="status" role="status" aria-live="polite"></p>
	<p id="warning"></p>
</main>
</body>
</html>
`;

export const PAGE_JS = `"use strict";
(() => {
	const STORE = "daycare-sync-key";
	const $ = (id) => document.getElementById(id);
	const valid = (k) => /^[^\\s#]{32,1024}$/.test(k);
	const fromLink = (text) => { const i = text.indexOf("#"); return (i >= 0 ? text.slice(i + 1) : text).trim(); };
	const remember = (k) => { try { localStorage.setItem(STORE, k); } catch {} };
	const recall = () => { try { return localStorage.getItem(STORE) || ""; } catch { return ""; } };

	let key = fromLink(location.hash);
	if (valid(key)) remember(key); else key = recall();

	const show = (ready) => { $("sync").hidden = !ready; $("setup").hidden = ready; };
	const status = (text, error = false, warning = "") => {
		$("status").textContent = text;
		$("status").className = error ? "error" : "";
		$("warning").textContent = warning;
	};
	show(valid(key));

	$("save").addEventListener("click", () => {
		const k = fromLink($("link").value);
		if (!valid(k)) return status("That doesn't look like a sync link. Copy the whole link and try again.", true);
		key = k;
		remember(k);
		show(true);
		status("");
	});

	$("run").addEventListener("click", async () => {
		const button = $("run");
		button.disabled = true;
		status("Syncing… this usually takes about 10 seconds.");
		try {
			const res = await fetch("/sync-now", { method: "POST", headers: { Authorization: "Bearer " + key }, cache: "no-store" });
			const body = await res.json().catch(() => ({}));
			if (res.status === 401) {
				try { localStorage.removeItem(STORE); } catch {}
				status("This link doesn't work anymore. Ask for a new one.", true);
				show(false);
			} else if (!res.ok) {
				status(body.message || "Sync failed. Try again in a few minutes.", true);
			} else {
				status(body.message, false, body.warning || "");
			}
		} catch {
			status("Couldn't reach the sync. Check your connection and try again.", true);
		} finally {
			button.disabled = false;
		}
	});
})();
`;

/** Plain-language result for the page: counts only, no times or notes. */
export function pageMessage(result: SyncResult): { message: string; warning?: string } {
	if (!result.reportFound) return { message: "There's no daycare report for today yet." };
	const count = (kind: string, one: string, many: string) => {
		const n = result.created.filter((e) => e.kind === kind).length;
		return n ? `${n} ${n === 1 ? one : many}` : "";
	};
	const added = [count("diaper", "diaper", "diapers"), count("bottle", "bottle", "bottles"), count("sleep", "nap", "naps")].filter(Boolean);
	const list = added.length > 1 ? `${added.slice(0, -1).join(", ")} and ${added.at(-1)}` : added[0];
	const manual = result.alreadyLoggedManually.length;
	const message = added.length
		? `Done! Added ${list} to Huckleberry.`
		: result.alreadySynced.length
			? "Already up to date. Nothing new since the last sync."
			: manual
				? "Nothing new to add. Everything was already logged in Huckleberry."
				: "Nothing to add yet.";
	const warning = result.published ? undefined : "The daycare hasn't published today's report yet, so it may be incomplete. Tap again after pickup to add the rest.";
	return { message, warning };
}
