import { SyncFailure } from "./errors";
import type { PlannedEntry } from "./mapping";
import type { SyncResult } from "./sync";

export function describeEntry(entry: PlannedEntry, timeZone: string): string {
	const time = (sec: number) => new Date(sec * 1000).toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
	switch (entry.kind) {
		case "diaper":
			return `${time(entry.start)} diaper (${[entry.mode, entry.diaperCream && "diaper cream", teacherNote(entry)].filter(Boolean).join(", ")})`;
		case "bottle":
			return `${time(entry.start)} bottle (${[`${entry.amount ?? "?"} ${entry.units} ${entry.bottleType.toLowerCase()}`, teacherNote(entry)].filter(Boolean).join(", ")})`;
		case "sleep":
			return `${time(entry.start)}–${time(entry.end)} nap`;
	}
}

/** Notifications pass through a third-party ntfy server, so they only flag that a teacher note exists. */
function teacherNote(entry: { teacherNote?: string }): string | undefined {
	return entry.teacherNote ? "teacher note" : undefined;
}

export function summarize(result: SyncResult, timeZone: string): { subject: string; text: string } {
	if (!result.reportFound) {
		return { subject: `Daycare sync ${result.date}: no Tadpoles report`, text: `No Tadpoles daily report was found for ${result.date}.` };
	}
	const counts = (kind: PlannedEntry["kind"]) => result.created.filter((e) => e.kind === kind).length;
	const subject = `Daycare sync ${result.date}: ${counts("diaper")} diapers, ${counts("bottle")} bottles, ${counts("sleep")} naps`;

	const section = (title: string, lines: string[]) => (lines.length ? [`${title}:`, ...lines.map((l) => `  • ${l}`), ""] : []);
	const unsupported = result.skipped.filter((s) => s.reason === "unsupported");
	const text = [
		...(result.dryRun ? ["DRY RUN — nothing was written to Huckleberry.", ""] : []),
		...(result.published ? [] : ["Note: the daycare hasn't published this report yet, so it may be incomplete.", ""]),
		...section("Added to Huckleberry", result.created.map((e) => describeEntry(e, timeZone))),
		...section("Already logged by hand (skipped)", result.alreadyLoggedManually.map((e) => describeEntry(e, timeZone))),
		...section("Not synced: unsupported in Tadpoles data", unsupported.map((s) => `${s.type}: ${s.detail}`)),
		`${result.alreadySynced.length} entries were already synced earlier.`,
	].join("\n");
	return { subject, text };
}

export interface NotificationReceipt {
	accepted: true;
	status: number;
}

/** An ntfy acknowledgment confirms publication, not delivery to a phone. */
export async function notify(env: Env, title: string, message: string, failure = false): Promise<NotificationReceipt> {
	let server: URL;
	try {
		server = new URL(env.NTFY_SERVER);
	} catch {
		throw new SyncFailure("ntfy-publish", "invalid-notification-config");
	}
	if (server.protocol !== "https:" || server.username || server.password || typeof env.NTFY_TOPIC !== "string" || !env.NTFY_TOPIC.trim()) {
		throw new SyncFailure("ntfy-publish", "invalid-notification-config");
	}
	const headers = new Headers({ "Content-Type": "application/json" });
	if (env.NTFY_TOKEN) headers.set("Authorization", `Bearer ${env.NTFY_TOKEN}`);
	// Keep normal caching for background delivery and reconnecting subscribers.
	const init: RequestInit = {
		method: "POST",
		redirect: "manual",
		headers,
		body: JSON.stringify({
			topic: env.NTFY_TOPIC,
			title,
			message: message.length > 3500 ? `${message.slice(0, 3500)}\n…(truncated)` : message,
			priority: failure ? 5 : 3,
			tags: [failure ? "warning" : "baby_bottle"],
		}),
	};
	let res: Response;
	for (let attempt = 1; ; attempt++) {
		try {
			res = await fetch(env.NTFY_SERVER, init);
		} catch {
			throw new SyncFailure("ntfy-publish", "request-failed");
		}
		// ntfy.sh rate-limits per IP, and Workers share egress IPs with other tenants, so a single
		// daily publish can still get 429. Wait (honoring Retry-After) and try again.
		if (res.status !== 429 || attempt >= RATE_LIMIT_RETRY_DELAYS_SEC.length + 1) break;
		console.log("ntfy rate-limited the publish; retrying", { attempt });
		await res.body?.cancel();
		await sleep(retryDelaySec(res.headers.get("Retry-After"), attempt) * 1000);
	}
	if (!res.ok) throw new SyncFailure("ntfy-publish", "unexpected", res.status);
	let receipt: unknown;
	try {
		receipt = await res.json();
	} catch {
		throw new SyncFailure("ntfy-publish", "invalid-response");
	}
	if (!receipt || typeof receipt !== "object" || !("event" in receipt) || receipt.event !== "message" ||
		!("topic" in receipt) || receipt.topic !== env.NTFY_TOPIC || !("id" in receipt) || typeof receipt.id !== "string" || !receipt.id) {
		throw new SyncFailure("ntfy-publish", "invalid-response");
	}
	return { accepted: true, status: res.status };
}

/** Waits before each retry after a 429; total stays well under the scheduled handler's time limit. */
const RATE_LIMIT_RETRY_DELAYS_SEC = [10, 30, 60, 120];
const MAX_RETRY_AFTER_SEC = 180;

function retryDelaySec(retryAfter: string | null, attempt: number): number {
	const fallback = RATE_LIMIT_RETRY_DELAYS_SEC[attempt - 1];
	const seconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : NaN;
	return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 1), MAX_RETRY_AFTER_SEC) : fallback;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
