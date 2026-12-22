import { safeDiagnostic } from "./errors";
import { notify, summarize } from "./notify";
import { PAGE_HTML, PAGE_JS, pageMessage } from "./page";
import { syncDate, type SyncResult } from "./sync";
import { firstSyncOfDay, scheduledRun, shouldNotify } from "./schedule";
import { localDate } from "./time";

export default {
	async scheduled(controller, env, ctx): Promise<void> {
		const firedAt = new Date(controller.scheduledTime);
		// UTC crons cover both sides of daylight saving; local time decides which ticks run.
		const run = scheduledRun(firedAt, env);
		if (!run) {
			console.log(`Skipping cron ${controller.cron}: outside the sync window in ${env.TIMEZONE}`);
			return;
		}
		const date = localDate(firedAt, env.TIMEZONE);
		let result: Awaited<ReturnType<typeof syncDate>>;
		try {
			result = await syncDate(env, date, false, { onlyIfPublished: run === "pickup-check" });
		} catch (error) {
			if (run === "pickup-check") {
				// Checks repeat every interval, so a brief outage shouldn't raise an alert each time.
				// The final run still alerts if the problem persists.
				console.error("Pickup check failed", safeDiagnostic(error));
				throw new Error("Pickup check failed");
			}
			console.error("Scheduled sync failed", safeDiagnostic(error));
			try {
				await notify(env, "Daycare sync FAILED", "The sync failed. Review account access and retry with an authenticated manual dry run.", true);
			} catch (notifyError) {
				console.error("Failure notification could not be delivered", safeDiagnostic(notifyError));
			}
			throw new Error("Scheduled sync failed");
		}
		if (run === "pickup-check" && !result.published) {
			console.log("Pickup check: report not published yet");
			return;
		}
		console.log(run === "pickup-check" ? "Pickup sync completed" : "Scheduled sync completed");
		if (!shouldNotify(run, result, env)) {
			console.log("Nothing new since an earlier sync today; no notification sent");
			return;
		}
		// The data is already in Huckleberry; a publishing problem must not be reported as a failed sync.
		if (!(await sendCompletionNotice(env, result))) throw new Error("Completion notification failed");
	},

	/**
	 * The "Sync now" page (/, /app.js, /sync-now) is on when SYNC_PAGE_TOKEN is set. The full manual
	 * API (/sync, /notify-test) is opt-in separately; GET previews, POST with write=1 writes.
	 */
	async fetch(request, env, ctx): Promise<Response> {
		const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Sync-Build": "sync-page-v1" };
		const reply = (body: string, status: number) => new Response(body, { status, headers });
		const url = new URL(request.url);
		if (syncPageEnabled(env) && PAGE_ROUTES.has(url.pathname)) return syncPage(request, url, env, ctx);
		if (env.MANUAL_SYNC_ENABLED !== "true" || (url.pathname !== "/sync" && url.pathname !== "/notify-test")) return reply("Not found", 404);
		if (!(await authorized(request, env.SYNC_TOKEN))) return reply("Unauthorized", 401);
		if (url.pathname === "/notify-test") {
			if (request.method !== "POST") return new Response("Notification tests require POST", { status: 405, headers: { ...headers, Allow: "POST" } });
			try {
				const receipt = await notify(env, "Daycare notification delivery test", "A notification test from the deployed Worker. No daycare data is included.");
				console.log("Notification test accepted by ntfy", { status: receipt.status });
				return Response.json({ ...receipt, message: "ntfy accepted the test notification; phone delivery is not confirmed" }, { headers });
			} catch (error) {
				const diagnostic = safeDiagnostic(error);
				console.error("Notification test failed", diagnostic);
				return reply(diagnostic, 502);
			}
		}
		if (request.method !== "GET" && request.method !== "POST") {
			return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET, POST" } });
		}
		const write = url.searchParams.get("write");
		if (write !== null && write !== "1") return reply("write must be 1 or omitted", 400);
		if (write === "1" && request.method !== "POST") return reply("Writes require POST", 405);
		const date = url.searchParams.get("date") ?? localDate(new Date(), env.TIMEZONE);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
			return reply("date must be a valid YYYY-MM-DD", 400);
		}
		try {
			const result = await syncDate(env, date, write !== "1");
			return Response.json({ summary: summarize(result, env.TIMEZONE), result }, { headers });
		} catch (error) {
			return reply(safeDiagnostic(error), 502);
		}
	},
} satisfies ExportedHandler<Env>;

const PAGE_ROUTES = new Set(["/", "/app.js", "/sync-now"]);
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function syncPageEnabled(env: Env): boolean {
	return typeof env.SYNC_PAGE_TOKEN === "string" && env.SYNC_PAGE_TOKEN.length >= 32;
}

/** Syncs today only, writes, and returns plain-language counts. Its key can't read past days or dry-run results. */
async function syncPage(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const headers = {
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
		"Content-Security-Policy": PAGE_CSP,
		"X-Sync-Build": "sync-page-v1",
	};
	const json = (body: object, status = 200) => Response.json(body, { status, headers });
	if (url.pathname !== "/sync-now") {
		if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
		const [body, type] = url.pathname === "/" ? [PAGE_HTML, "text/html; charset=utf-8"] : [PAGE_JS, "text/javascript; charset=utf-8"];
		return new Response(request.method === "HEAD" ? null : body, { headers: { ...headers, "Content-Type": type } });
	}
	if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "POST" } });
	if (!(await authorized(request, env.SYNC_PAGE_TOKEN ?? ""))) return json({ message: "Unauthorized" }, 401);
	// Checked after authorization, so strangers can't lock out the people who have the link.
	const { success } = await env.SYNC_PAGE_LIMITER.limit({ key: "sync-now" });
	if (!success) return json({ message: "Too many tries. Wait a minute and try again." }, 429);
	let result: SyncResult;
	try {
		result = await syncDate(env, localDate(new Date(), env.TIMEZONE), false);
	} catch (error) {
		const diagnostic = safeDiagnostic(error);
		console.error("Sync page run failed", diagnostic);
		return json({ message: `Sync failed. Try again in a few minutes. (${diagnostic})` }, 502);
	}
	console.log("Sync page run completed");
	// Same rule as pickup checks: the day's first sync notifies, so later cron runs stay quiet.
	if (firstSyncOfDay(result)) ctx.waitUntil(sendCompletionNotice(env, result));
	return json(pageMessage(result));
}

/** Publishes the completion notification; returns false (after logging) if ntfy didn't accept it. */
async function sendCompletionNotice(env: Env, result: SyncResult): Promise<boolean> {
	const detailed = env.NOTIFICATION_DETAILS === "true";
	const { subject, text } = summarize(result, env.TIMEZONE);
	try {
		const receipt = await notify(env, detailed ? subject : "Daycare sync completed",
			detailed ? text : "Sync completed. Use an authenticated manual dry run to review details.");
		console.log("Notification accepted by ntfy", { status: receipt.status });
		return true;
	} catch (error) {
		console.error("Completion notification failed", safeDiagnostic(error));
		return false;
	}
}

async function authorized(request: Request, token: string): Promise<boolean> {
	if (!token || token.length < 32) return false;
	const match = /^Bearer ([^\s]+)$/.exec(request.headers.get("Authorization") ?? "");
	if (!match || match[1].length > 1024) return false;
	const given = match[1];
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(given)), crypto.subtle.digest("SHA-256", enc.encode(token))]);
	return crypto.subtle.timingSafeEqual(a, b);
}
