import type { CaptureRecord } from "@pwrsnap/shared";

export function mergeOpenedLiveRecords(
  records: readonly CaptureRecord[],
  openedRecords: readonly CaptureRecord[]
): CaptureRecord[] {
  const byId = new Map<string, CaptureRecord>();
  const fetchedIds = new Set<string>();
  const collapsedSetIds = new Set<string>();

  for (const record of records) {
    fetchedIds.add(record.id);
    if (record.deleted_at === null) {
      byId.set(record.id, record);
      if (record.set_id != null && (record.set_count ?? 0) >= 2) {
        collapsedSetIds.add(record.set_id);
      }
    }
  }

  for (const record of openedRecords) {
    if (record.deleted_at !== null || fetchedIds.has(record.id)) continue;
    // Do not inject a non-representative member as a second card when its
    // group is already represented by a collapsed card in `records`.
    if (record.set_id != null && collapsedSetIds.has(record.set_id)) continue;
    byId.set(record.id, record);
  }

  return Array.from(byId.values());
}
