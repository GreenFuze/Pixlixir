/**
 * Writes capture dates in place and reads each batch back (ADR-0007). Used by the Wrong dates fix and
 * by the Local API's date changes; kept apart from the scan so either can use it alone.
 */

import type { DateChange, ItemFileInfo } from "../domain/types.js";
import { ErrorCode, PixError } from "../shared/errors.js";

export interface FileInfoSource {
  readItemInfo(mediaKeys: string[]): Promise<ItemFileInfo[]>;
}

/** One date to write, and how to find the item again to check it. */
export interface PlannedDate extends DateChange {
  mediaKey: string;
  /** Names the item if its date does not stick. */
  fileName: string;
}

export interface DateWriter extends FileInfoSource {
  setDates(changes: DateChange[]): Promise<void>;
}

/** Writes dates in batches and reads every batch back: a date that did not stick stops the run. */
export class DateFixApplier {
  static readonly BATCH = 100;
  private static readonly NAMES_IN_ERROR = 3;

  constructor(private readonly writer: DateWriter) {}

  /** `onApplied` gets the media keys confirmed so far, before any failure is thrown. */
  async run(changes: readonly PlannedDate[], shouldStop: () => boolean, onApplied: (mediaKeys: string[]) => Promise<void> | void): Promise<void> {
    for (let i = 0; i < changes.length; i += DateFixApplier.BATCH) {
      if (shouldStop()) return;
      const batch = changes.slice(i, i + DateFixApplier.BATCH);
      await this.writer.setDates(batch.map(({ dedupKey, takenAtMs, timezoneOffsetMs }) => ({ dedupKey, takenAtMs, timezoneOffsetMs })));

      // Paragraph: read back. Google stores whole seconds, so that is what is compared.
      const back = new Map((await this.writer.readItemInfo(batch.map((c) => c.mediaKey))).map((x) => [x.mediaKey, x]));
      const seconds = (ms: number) => Math.floor(ms / 1000);
      const stuck = (c: PlannedDate) => {
        const now = back.get(c.mediaKey);
        return now !== undefined && seconds(now.takenAtMs) === seconds(c.takenAtMs) && seconds(now.timezoneOffsetMs) === seconds(c.timezoneOffsetMs);
      };
      const good = batch.filter(stuck);
      await onApplied(good.map((c) => c.mediaKey));
      if (good.length < batch.length) {
        const failed = batch.filter((c) => !stuck(c));
        const names = failed.slice(0, DateFixApplier.NAMES_IN_ERROR).map((c) => c.fileName).join(", ");
        throw new PixError(ErrorCode.DateNotApplied, `${failed.length} of ${batch.length} items did not get the new date: ${names}. Stopped.`, {
          failed: failed.length,
          batch: batch.length,
          examples: failed.slice(0, DateFixApplier.NAMES_IN_ERROR).map((c) => ({ fileName: c.fileName, mediaKey: c.mediaKey, wantedMs: c.takenAtMs, wantedOffsetMs: c.timezoneOffsetMs, gotMs: back.get(c.mediaKey)?.takenAtMs ?? null, gotOffsetMs: back.get(c.mediaKey)?.timezoneOffsetMs ?? null })),
        });
      }
    }
  }
}
