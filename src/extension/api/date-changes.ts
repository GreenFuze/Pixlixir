/**
 * The Local API's date changes (POST /v1/items/dates, ADR-0012). A `date` moves an item to that day
 * where it was taken, keeping its time of day and offset; a `takenAt` sets the exact time and offset.
 * Every item is read before anything is written, and every write is read back (DateFixApplier).
 */

import pLimit from "p-limit";
import type { MediaItemInfo } from "../../domain/types.js";
import { DateFixApplier, type DateWriter } from "../../scan/date-applier.js";
import { ApiError, ApiShapes } from "./api-types.js";

export type DateRequest = { mediaKey: string; date: string } | { mediaKey: string; takenAt: string };

/** What a date change needs from one account's library. */
export interface DateLibrary extends DateWriter {
  getItem(mediaKey: string): Promise<MediaItemInfo>;
}

export interface DateChangeResult {
  mediaKey: string;
  fileName: string | null;
  before: string;
  after: string;
  /** False when the item already had this time: nothing was written. */
  changed: boolean;
}

type When = { takenAtMs: number; timezoneOffsetMs: number };

/** The capture time an item gets from one request. */
export class DateTarget {
  static readonly DAY_MS = 86_400_000;

  static of(item: When, req: DateRequest): When {
    // Paragraph: a day: the same time of day and offset, on that day where the item was taken.
    if ("date" in req) {
      const day = Date.parse(`${req.date}T00:00:00Z`);
      if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== req.date) throw new ApiError("BAD_REQUEST", `Not a calendar day: ${req.date}.`, { mediaKey: req.mediaKey });
      const local = item.takenAtMs + item.timezoneOffsetMs;
      const timeOfDay = ((local % DateTarget.DAY_MS) + DateTarget.DAY_MS) % DateTarget.DAY_MS;
      return { takenAtMs: day + timeOfDay - item.timezoneOffsetMs, timezoneOffsetMs: item.timezoneOffsetMs };
    }

    // Paragraph: an exact time: its instant, and the offset written in it.
    const m = /(?:Z|([+-])(\d{2}):(\d{2}))$/i.exec(req.takenAt);
    const takenAtMs = Date.parse(req.takenAt);
    if (!m || !Number.isFinite(takenAtMs)) throw new ApiError("BAD_REQUEST", `Not an RFC 3339 time with an offset: ${req.takenAt}.`, { mediaKey: req.mediaKey });
    const minutes = m[1] === undefined ? 0 : (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
    return { takenAtMs, timezoneOffsetMs: minutes * 60_000 };
  }

  /** Google keeps whole seconds, so that is what counts as the same. */
  static same(a: When, b: When): boolean {
    const s = (ms: number) => Math.floor(ms / 1000);
    return s(a.takenAtMs) === s(b.takenAtMs) && s(a.timezoneOffsetMs) === s(b.timezoneOffsetMs);
  }
}

export class DateChanger {
  /** Items per call: one batch of the date writer. */
  static readonly MAX_ITEMS = DateFixApplier.BATCH;
  /** Items read from Google at once before writing. */
  static readonly READS_AT_ONCE = 4;

  constructor(private readonly lib: DateLibrary) {}

  async apply(requests: readonly DateRequest[]): Promise<{ items: DateChangeResult[] }> {
    if (requests.length > DateChanger.MAX_ITEMS) throw new ApiError("BAD_REQUEST", `At most ${DateChanger.MAX_ITEMS} items per call.`, { given: requests.length });

    // Paragraph: every item first, so an unknown key or a bad date stops the call before anything is written.
    const limit = pLimit(DateChanger.READS_AT_ONCE);
    const items = await Promise.all(requests.map((r) => limit(() => this.read(r.mediaKey))));
    const plans = requests.map((req, i) => {
      const item = items[i]!;
      return { item, target: DateTarget.of(item, req) };
    });

    // Paragraph: write the ones that differ and read them back; a failure says which were changed.
    const todo = plans.filter((p) => !DateTarget.same(p.item, p.target));
    const changed = new Set<string>();
    try {
      await new DateFixApplier(this.lib).run(
        todo.map((p) => ({ mediaKey: p.item.ref.mediaKey, fileName: p.item.fileName ?? p.item.ref.mediaKey, dedupKey: p.item.dedupKey, ...p.target })),
        () => false,
        (keys) => { for (const k of keys) changed.add(k); },
      );
    } catch (err) {
      const e = ApiError.from(err);
      throw new ApiError(e.code, e.message, { ...e.details, changed: [...changed] });
    }

    // Paragraph: each item's time before and after, where it was taken.
    return {
      items: plans.map((p) => ({
        mediaKey: p.item.ref.mediaKey,
        fileName: p.item.fileName,
        before: ApiShapes.localTime(p.item.takenAtMs, p.item.timezoneOffsetMs),
        after: ApiShapes.localTime(p.target.takenAtMs, p.target.timezoneOffsetMs),
        changed: changed.has(p.item.ref.mediaKey),
      })),
    };
  }

  private async read(mediaKey: string): Promise<MediaItemInfo> {
    try {
      return await this.lib.getItem(mediaKey);
    } catch (err) {
      const e = ApiError.from(err, true);
      throw new ApiError(e.code, e.code === "NOT_FOUND" ? `No item ${mediaKey} in this account. Nothing was changed.` : `${e.message} (reading ${mediaKey}; nothing was changed)`, { ...e.details, mediaKey });
    }
  }
}
