import type { SyncResult } from "./sync";
import { localHour, localMinute } from "./time";

/**
 * - "final": SYNC_HOUR:00 local. Always writes, like a single daily run.
 * - "pickup-check": from SYNC_START_HOUR until then. Writes only once Tadpoles marks the day's
 *   report published, which daycares do at checkout, so an early pickup syncs within one cron interval.
 */
export type ScheduledRun = "pickup-check" | "final";

export interface ScheduleConfig {
	TIMEZONE: string;
	SYNC_HOUR: string;
	SYNC_START_HOUR?: string;
}

/**
 * What a cron tick should do, or null to skip it. The UTC crons fire across a window wide enough
 * for both sides of daylight saving; this decides by local time which ticks count.
 */
export function scheduledRun(at: Date, config: ScheduleConfig): ScheduledRun | null {
	const hour = localHour(at, config.TIMEZONE);
	const finalHour = Number(config.SYNC_HOUR);
	if (hour === finalHour) return localMinute(at, config.TIMEZONE) === 0 ? "final" : null;
	const startHour = pickupStartHour(config);
	return startHour !== undefined && hour >= startHour && hour < finalHour ? "pickup-check" : null;
}

/** SYNC_START_HOUR when it's a valid hour before SYNC_HOUR; otherwise pickup checks are off. */
export function pickupStartHour(config: ScheduleConfig): number | undefined {
	const value = config.SYNC_START_HOUR?.trim() ?? "";
	if (!/^\d{1,2}$/.test(value)) return undefined;
	const hour = Number(value);
	return hour < Number(config.SYNC_HOUR) ? hour : undefined;
}

/**
 * One notification per day where possible, without storing state: a run that finds entries an
 * earlier run already wrote stays quiet unless it added something new at the final run.
 */
export function shouldNotify(run: ScheduledRun, result: SyncResult, config: ScheduleConfig): boolean {
	if (run === "pickup-check") return firstSyncOfDay(result);
	const handledByPickupCheck = pickupStartHour(config) !== undefined && result.created.length === 0 && result.alreadySynced.length > 0;
	return !handledByPickupCheck;
}

/** True when this run wrote the day's first entries; later runs find them already synced. */
export function firstSyncOfDay(result: SyncResult): boolean {
	return result.created.length > 0 && result.alreadySynced.length === 0;
}
