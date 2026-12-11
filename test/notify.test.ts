import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeEntry, notify } from "../src/notify";

const env = { NTFY_SERVER: "https://ntfy.sh", NTFY_TOPIC: "secret-topic" } as Env;

describe("notify", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("publishes JSON to the topic, high priority on failure, trimmed to ntfy's size limit", async () => {
		const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ event: "message", topic: env.NTFY_TOPIC, id: "test-id" }));
		vi.stubGlobal("fetch", fetchMock);
		const receipt = await notify(env, "Daycare sync 2026-06-12 FAILED", "x".repeat(10_000), true);
		expect(receipt).toEqual({ accepted: true, status: 200 });

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://ntfy.sh");
		// Cached messages remain available for background delivery/reconnection.
		expect(new Headers(init.headers).has("Cache")).toBe(false);
		expect(new Headers(init.headers).has("X-Cache")).toBe(false);
		const body = JSON.parse(init.body as string);
		expect(body).toMatchObject({ topic: "secret-topic", title: "Daycare sync 2026-06-12 FAILED", priority: 5 });
		expect(body.message.length).toBeLessThan(4000);
	});

	it("throws when ntfy rejects the message", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 403 })));
		await expect(notify(env, "t", "m")).rejects.toMatchObject({ stage: "ntfy-publish", status: 403 });
	});
});

describe("rate limiting", () => {
	const ack = () => Response.json({ event: "message", topic: env.NTFY_TOPIC, id: "test-id" });
	const limited = (retryAfter?: string) => new Response("slow down", { status: 429, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("retries after a 429, honoring Retry-After, and resends the same message", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(limited("7")).mockResolvedValueOnce(ack());
		vi.stubGlobal("fetch", fetchMock);
		const pending = notify(env, "t", "m");
		await vi.advanceTimersByTimeAsync(6_999);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		await expect(pending).resolves.toEqual({ accepted: true, status: 200 });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[1][1].body).toBe(fetchMock.mock.calls[0][1].body);
	});

	it("gives up after repeated 429s and reports the status", async () => {
		const fetchMock = vi.fn().mockImplementation(async () => limited());
		vi.stubGlobal("fetch", fetchMock);
		const pending = expect(notify(env, "t", "m")).rejects.toMatchObject({ stage: "ntfy-publish", status: 429 });
		await vi.runAllTimersAsync();
		await pending;
		expect(fetchMock).toHaveBeenCalledTimes(5);
	});

	it("does not retry other errors", async () => {
		const fetchMock = vi.fn().mockImplementation(async () => new Response("nope", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);
		await expect(notify(env, "t", "m")).rejects.toMatchObject({ status: 500 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});


describe("notification acknowledgment", () => {
	afterEach(() => vi.unstubAllGlobals());
	it.each([{}, null, { event: "open", topic: "secret-topic", id: "x" }, { event: "message", topic: "wrong-topic", id: "x" }, { event: "message", topic: "secret-topic" }])("rejects a successful HTTP response without a matching publish acknowledgment", async (body) => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));
		await expect(notify(env, "t", "m")).rejects.toMatchObject({ stage: "ntfy-publish", reason: "invalid-response" });
	});
	it("sanitizes invalid JSON and network failures", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("PRIVATE DATA")));
		await expect(notify(env, "t", "m")).rejects.toMatchObject({ stage: "ntfy-publish", reason: "invalid-response", message: "Sync failed" });
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("SECRET TOPIC")));
		await expect(notify(env, "t", "m")).rejects.toMatchObject({ stage: "ntfy-publish", reason: "request-failed", message: "Sync failed" });
	});
});

describe("describeEntry", () => {
	it("flags teacher notes without sending their text to ntfy", () => {
		const tz = "America/New_York";
		const diaper = describeEntry({ kind: "diaper", sourceId: "d", start: 1781286120, mode: "both", diaperCream: true, teacherNote: "Slight redness" }, tz);
		const bottle = describeEntry({ kind: "bottle", sourceId: "b", start: 1781271780, amount: 5, units: "oz", bottleType: "Breast Milk", teacherNote: "Only half" }, tz);
		expect(diaper).toBe("1:42 PM diaper (both, diaper cream, teacher note)");
		expect(bottle).toBe("9:43 AM bottle (5 oz breast milk, teacher note)");
		expect(describeEntry({ kind: "diaper", sourceId: "d", start: 1781286120, mode: "pee", diaperCream: false }, tz)).toBe("1:42 PM diaper (pee)");
	});
});
