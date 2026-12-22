import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { pickupStartHour, scheduledRun, shouldNotify } from "../src/schedule";
import { syncDate, type SyncResult } from "../src/sync";
import { localHour, localMinute } from "../src/time";

vi.mock("../src/sync", () => ({ syncDate: vi.fn() }));

const config = { TIMEZONE: "America/New_York", SYNC_START_HOUR: "11", SYNC_HOUR: "17" };
const env = { ...config, NTFY_SERVER: "https://ntfy.sh", NTFY_TOPIC: "private" } as unknown as Env;
const entry = { kind: "diaper", sourceId: "x", start: 0, mode: "pee", diaperCream: false } as any;
const result = (over: Partial<SyncResult> = {}): SyncResult => ({
	date: "2026-06-12", dryRun: false, reportFound: true, published: true, created: [], alreadySynced: [], alreadyLoggedManually: [], skipped: [], ...over,
});

/** Every tick of the committed "*\/30 15-22 * * mon-fri" cron on one UTC day. */
const ticks = (y: number, m: number, d: number) =>
	Array.from({ length: 16 }, (_, i) => new Date(Date.UTC(y, m, d, 15 + Math.floor(i / 2), (i % 2) * 30)));
const local = (at: Date) => `${localHour(at, config.TIMEZONE)}:${String(localMinute(at, config.TIMEZONE)).padStart(2, "0")}`;

describe("scheduledRun", () => {
	// Fri Oct 30 (EDT) and Mon Nov 2 (EST); DST ends Sun Nov 1 2026.
	it.each([["EDT", 30], ["EST", 33]])("checks every half hour from 11am and runs once at 5pm (%s)", (_, day) => {
		const runs = ticks(2026, 9, day).map((at) => [local(at), scheduledRun(at, config)]).filter(([, run]) => run);
		expect(runs.filter(([, run]) => run === "final")).toEqual([["17:00", "final"]]);
		expect(runs.filter(([, run]) => run === "pickup-check").map(([time]) => time)).toEqual([
			"11:00", "11:30", "12:00", "12:30", "13:00", "13:30", "14:00", "14:30", "15:00", "15:30", "16:00", "16:30",
		]);
	});

	it("uses local minutes, so half-hour-offset zones still get one final run", () => {
		const india = { TIMEZONE: "Asia/Kolkata", SYNC_HOUR: "17" };
		expect(scheduledRun(new Date(Date.UTC(2026, 5, 12, 11, 30)), india)).toBe("final");
		expect(scheduledRun(new Date(Date.UTC(2026, 5, 12, 11, 0)), india)).toBeNull();
	});

	it.each([undefined, "", "abc", "17", "18", "-1"])("turns pickup checks off for SYNC_START_HOUR=%j", (start) => {
		expect(pickupStartHour({ ...config, SYNC_START_HOUR: start })).toBeUndefined();
		expect(scheduledRun(new Date(Date.UTC(2026, 5, 12, 16)), { ...config, SYNC_START_HOUR: start })).toBeNull(); // noon EDT
	});
});

describe("shouldNotify", () => {
	it("notifies the first pickup check that writes, not later ones", () => {
		expect(shouldNotify("pickup-check", result({ created: [entry] }), config)).toBe(true);
		expect(shouldNotify("pickup-check", result({ created: [entry], alreadySynced: [entry] }), config)).toBe(false);
		expect(shouldNotify("pickup-check", result(), config)).toBe(false);
	});

	it("keeps the final run quiet when a pickup check already synced the day", () => {
		expect(shouldNotify("final", result({ alreadySynced: [entry] }), config)).toBe(false);
		expect(shouldNotify("final", result({ created: [entry], alreadySynced: [entry] }), config)).toBe(true);
		expect(shouldNotify("final", result(), config)).toBe(true);
		expect(shouldNotify("final", result({ reportFound: false, published: false }), config)).toBe(true);
	});

	it("always notifies the final run when pickup checks are off", () => {
		expect(shouldNotify("final", result({ alreadySynced: [entry] }), { ...config, SYNC_START_HOUR: undefined })).toBe(true);
	});
});

describe("scheduled handler", () => {
	const fire = (iso: string) => worker.scheduled({ scheduledTime: Date.parse(iso), cron: "*/30 15-22 * * mon-fri" } as ScheduledController, env, {} as ExecutionContext);
	const ntfy = vi.fn(async () => Response.json({ event: "message", topic: "private", id: "id" }));
	let log: ReturnType<typeof vi.spyOn>;
	let error: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubGlobal("fetch", ntfy);
		log = vi.spyOn(console, "log").mockImplementation(() => {});
		error = vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		log.mockRestore();
		error.mockRestore();
	});

	it("waits quietly while the report is unpublished", async () => {
		vi.mocked(syncDate).mockResolvedValue(result({ published: false }));
		await fire("2026-06-12T16:30:00Z"); // 12:30pm EDT
		expect(syncDate).toHaveBeenCalledWith(env, "2026-06-12", false, { onlyIfPublished: true });
		expect(log).toHaveBeenCalledWith("Pickup check: report not published yet");
		expect(ntfy).not.toHaveBeenCalled();
	});

	it("syncs and notifies at the first check after pickup", async () => {
		vi.mocked(syncDate).mockResolvedValue(result({ created: [entry] }));
		await fire("2026-06-12T16:30:00Z");
		expect(log).toHaveBeenCalledWith("Pickup sync completed");
		expect(ntfy).toHaveBeenCalledTimes(1);
		expect(JSON.parse((ntfy.mock.calls[0] as any)[1].body).title).toBe("Daycare sync completed");
	});

	it("does not notify again for later checks or the final run", async () => {
		vi.mocked(syncDate).mockResolvedValue(result({ alreadySynced: [entry] }));
		await fire("2026-06-12T17:00:00Z"); // 1pm EDT
		await fire("2026-06-12T21:00:00Z"); // 5pm EDT
		expect(syncDate).toHaveBeenLastCalledWith(env, "2026-06-12", false, { onlyIfPublished: false });
		expect(ntfy).not.toHaveBeenCalled();
	});

	it("logs pickup check failures without a FAILED alert, leaving that to the final run", async () => {
		vi.mocked(syncDate).mockRejectedValue(new Error("PRIVATE"));
		await expect(fire("2026-06-12T16:30:00Z")).rejects.toThrow("Pickup check failed");
		expect(ntfy).not.toHaveBeenCalled();
		await expect(fire("2026-06-12T21:00:00Z")).rejects.toThrow("Scheduled sync failed");
		expect(JSON.parse((ntfy.mock.calls[0] as any)[1].body).title).toBe("Daycare sync FAILED");
		expect(JSON.stringify(error.mock.calls)).not.toContain("PRIVATE");
	});

	it("skips ticks before the window and after the final run", async () => {
		await fire("2026-06-12T14:30:00Z"); // 10:30am EDT
		await fire("2026-06-12T21:30:00Z"); // 5:30pm EDT
		expect(syncDate).not.toHaveBeenCalled();
	});
});
