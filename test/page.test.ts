import { timingSafeEqual, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { PAGE_HTML, PAGE_JS, pageMessage } from "../src/page";
import { syncDate, type SyncResult } from "../src/sync";

vi.mock("../src/sync", () => ({ syncDate: vi.fn() }));

const pageToken = "p".repeat(64);
const limiter = { limit: vi.fn(async () => ({ success: true })) };
const env = {
	SYNC_PAGE_TOKEN: pageToken,
	SYNC_PAGE_LIMITER: limiter,
	SYNC_TOKEN: "s".repeat(64),
	MANUAL_SYNC_ENABLED: "true",
	TIMEZONE: "America/New_York",
	SYNC_HOUR: "17",
	NTFY_SERVER: "https://ntfy.sh",
	NTFY_TOPIC: "private",
} as unknown as Env;
const entry = (kind: string) => ({ kind, sourceId: "x", start: 0 }) as any;
const result = (over: Partial<SyncResult> = {}): SyncResult => ({
	date: "2026-12-22", dryRun: false, reportFound: true, published: true, created: [], alreadySynced: [], alreadyLoggedManually: [], skipped: [], ...over,
});

let waited: Promise<unknown>[];
const ctx = () => ({ waitUntil: (p: Promise<unknown>) => waited.push(p) }) as unknown as ExecutionContext;
const call = (path: string, init: RequestInit = {}, bindings = env) =>
	worker.fetch(new Request(`https://worker.example${path}`, init) as Parameters<typeof worker.fetch>[0], bindings, ctx());
const syncNow = (key = pageToken, bindings = env) => call("/sync-now", { method: "POST", headers: { Authorization: `Bearer ${key}` } }, bindings);
const ntfy = vi.fn(async () => Response.json({ event: "message", topic: "private", id: "id" }));

beforeEach(() => {
	vi.clearAllMocks();
	waited = [];
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-22T17:30:00Z")); // 12:30pm Eastern
	vi.stubGlobal("crypto", { subtle: { digest: webcrypto.subtle.digest.bind(webcrypto.subtle), timingSafeEqual: (a: ArrayBuffer, b: ArrayBuffer) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b)) } });
	vi.stubGlobal("fetch", ntfy);
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.mocked(syncDate).mockResolvedValue(result({ created: [entry("diaper")] }));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("sync page access", () => {
	it.each([undefined, "", "short"])("is off unless SYNC_PAGE_TOKEN is at least 32 characters (%j)", async (token) => {
		const bindings = { ...env, SYNC_PAGE_TOKEN: token } as Env;
		expect((await call("/", {}, bindings)).status).toBe(404);
		expect((await syncNow(token ?? "", bindings)).status).toBe(404);
		expect(syncDate).not.toHaveBeenCalled();
	});

	it("serves the page and script with a strict content policy and no caching or referrers", async () => {
		for (const [path, type] of [["/", "text/html"], ["/app.js", "text/javascript"]]) {
			const res = await call(path);
			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toContain(type);
			expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'; script-src 'self'");
			expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
			expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
			expect(res.headers.get("Cache-Control")).toBe("no-store");
		}
		expect((await call("/", { method: "POST" })).status).toBe(405);
	});

	it.each(["", "Bearer wrong", `Bearer ${"s".repeat(64)}`, pageToken])("rejects bad authorization, including the manual API token (%s)", async (header) => {
		const res = await call("/sync-now", { method: "POST", headers: { Authorization: header } });
		expect(res.status).toBe(401);
		expect(syncDate).not.toHaveBeenCalled();
		expect(limiter.limit).not.toHaveBeenCalled();
	});

	it("does not let the page key use the full manual API", async () => {
		const res = await call("/sync?date=2026-06-01", { headers: { Authorization: `Bearer ${pageToken}` } });
		expect(res.status).toBe(401);
		expect(syncDate).not.toHaveBeenCalled();
	});

	it("requires POST", async () => {
		const res = await call("/sync-now", { headers: { Authorization: `Bearer ${pageToken}` } });
		expect(res.status).toBe(405);
		expect(syncDate).not.toHaveBeenCalled();
	});

	it("rate-limits authorized runs without syncing", async () => {
		limiter.limit.mockResolvedValueOnce({ success: false });
		const res = await syncNow();
		expect(res.status).toBe(429);
		expect(((await res.json()) as { message: string }).message).toMatch(/Too many tries/);
		expect(syncDate).not.toHaveBeenCalled();
	});
});

describe("sync page runs", () => {
	it("writes today's local date and returns a plain message", async () => {
		const res = await syncNow();
		expect(res.status).toBe(200);
		expect(syncDate).toHaveBeenCalledWith(env, "2026-12-22", false);
		expect(await res.json()).toEqual({ message: "Done! Added 1 diaper to Huckleberry." });
	});

	it("notifies on the day's first sync, like a pickup check", async () => {
		await syncNow();
		await Promise.all(waited);
		expect(ntfy).toHaveBeenCalledTimes(1);
		expect(JSON.parse((ntfy.mock.calls[0] as any)[1].body).title).toBe("Daycare sync completed");
	});

	it("stays quiet when the day was already synced", async () => {
		vi.mocked(syncDate).mockResolvedValue(result({ created: [entry("diaper")], alreadySynced: [entry("bottle")] }));
		await syncNow();
		expect(waited).toHaveLength(0);
		expect(ntfy).not.toHaveBeenCalled();
	});

	it("reports failures with only the safe diagnostic", async () => {
		vi.mocked(syncDate).mockRejectedValue(Object.assign(new Error("PRIVATE ACCOUNT DATA"), { stage: "tadpoles-login" }));
		const res = await syncNow();
		expect(res.status).toBe(502);
		const text = await res.text();
		expect(text).toContain("Sync failed");
		expect(text).not.toContain("PRIVATE");
	});
});

describe("pageMessage", () => {
	it.each([
		[result({ reportFound: false, published: false }), "There's no daycare report for today yet."],
		[result({ created: [entry("diaper"), entry("diaper"), entry("bottle"), entry("sleep")] }), "Done! Added 2 diapers, 1 bottle and 1 nap to Huckleberry."],
		[result({ created: [entry("bottle"), entry("bottle")] }), "Done! Added 2 bottles to Huckleberry."],
		[result({ alreadySynced: [entry("diaper")] }), "Already up to date. Nothing new since the last sync."],
		[result({ alreadyLoggedManually: [entry("diaper")] }), "Nothing new to add. Everything was already logged in Huckleberry."],
		[result(), "Nothing to add yet."],
	])("describes the result", (r, message) => {
		expect(pageMessage(r).message).toBe(message);
	});

	it("warns when the report isn't published yet", () => {
		expect(pageMessage(result({ published: false, created: [entry("diaper")] })).warning).toMatch(/hasn't published/);
		expect(pageMessage(result()).warning).toBeUndefined();
	});
});

/** Runs the page script against a minimal DOM: just the elements and APIs it touches. */
function loadPage(hash: string, stored: Record<string, string> = {}, respond?: () => Promise<Response>) {
	const ids = [...PAGE_HTML.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
	const el: Record<string, any> = Object.fromEntries(ids.map((id) => {
		const listeners: Record<string, () => unknown> = {};
		return [id, { id, hidden: id === "sync" || id === "setup", textContent: "", className: "", value: "", disabled: false, listeners, addEventListener: (t: string, f: () => unknown) => (listeners[t] = f) }];
	}));
	const store = { ...stored };
	const pageFetch = vi.fn(respond ?? (async () => Response.json({ message: "Done! Added 1 diaper to Huckleberry." })));
	new Function("document", "location", "localStorage", "fetch", PAGE_JS)(
		{ getElementById: (id: string) => el[id] },
		{ hash },
		{ getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => (store[k] = v), removeItem: (k: string) => delete store[k] },
		pageFetch,
	);
	return { el, store, pageFetch, click: (id: string) => el[id].listeners.click() };
}

describe("page script", () => {
	it("uses the key from the link, remembers it, and sends it only as a Bearer header", async () => {
		const page = loadPage(`#${pageToken}`);
		expect(page.el.sync.hidden).toBe(false);
		expect(page.el.setup.hidden).toBe(true);
		expect(Object.values(page.store)).toEqual([pageToken]);
		await page.click("run");
		expect(page.pageFetch).toHaveBeenCalledWith("/sync-now", expect.objectContaining({ method: "POST", headers: { Authorization: `Bearer ${pageToken}` } }));
		expect(page.el.status.textContent).toBe("Done! Added 1 diaper to Huckleberry.");
		expect(page.el.run.disabled).toBe(false);
	});

	it("falls back to the remembered key when a shortcut drops the link's #key", () => {
		expect(loadPage("", { "daycare-sync-key": pageToken }).el.sync.hidden).toBe(false);
	});

	it("asks for the link when there is no key, and accepts a pasted link", () => {
		const page = loadPage("");
		expect(page.el.setup.hidden).toBe(false);
		page.el.link.value = "not a link";
		page.click("save");
		expect(page.el.status.className).toBe("error");
		page.el.link.value = `https://worker.example/#${pageToken}`;
		page.click("save");
		expect(page.el.sync.hidden).toBe(false);
		expect(Object.values(page.store)).toEqual([pageToken]);
	});

	it("forgets a rejected key and asks for a new link", async () => {
		const page = loadPage(`#${pageToken}`, {}, async () => Response.json({ message: "Unauthorized" }, { status: 401 }));
		await page.click("run");
		expect(page.store).toEqual({});
		expect(page.el.setup.hidden).toBe(false);
		expect(page.el.status.textContent).toMatch(/doesn't work anymore/);
	});

	it("shows server errors and the unpublished warning", async () => {
		const failing = loadPage(`#${pageToken}`, {}, async () => Response.json({ message: "Too many tries. Wait a minute and try again." }, { status: 429 }));
		await failing.click("run");
		expect(failing.el.status).toMatchObject({ textContent: "Too many tries. Wait a minute and try again.", className: "error" });

		const partial = loadPage(`#${pageToken}`, {}, async () => Response.json({ message: "Done!", warning: "may be incomplete" }));
		await partial.click("run");
		expect(partial.el.warning.textContent).toBe("may be incomplete");
	});
});
