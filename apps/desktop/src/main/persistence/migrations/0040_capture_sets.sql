-- 0040_capture_sets — capture sets (Library groups) for Burst Review and
-- Multi-pick Separate.
--
-- Captures created together as a group share one opaque `set_id` and carry
-- their 0-based display order in `set_index`. Neither is a foreign key:
-- trashing or purging one member leaves the remaining members intact, and
-- when only one live member remains, timeline collapse renders it as an
-- ordinary snap.
--
-- The bundle manifest carries the same two fields so groups survive a
-- rebuilt SQLite index (see BundleManifestV2).
ALTER TABLE captures ADD COLUMN set_id TEXT;
ALTER TABLE captures ADD COLUMN set_index INTEGER;

CREATE INDEX IF NOT EXISTS idx_captures_set_member
  ON captures (set_id, deleted_at, captured_at DESC, id DESC)
  WHERE set_id IS NOT NULL;

-- Display-order index for `listSetMembers` and `hydrateCollapsedSetSummaries`
-- (`LIMIT 3` previews without temp-sorting or transferring full sets).
CREATE INDEX IF NOT EXISTS idx_captures_set_preview
  ON captures (set_id, deleted_at, COALESCE(set_index, 2147483647), captured_at, id)
  WHERE set_id IS NOT NULL;

-- Restore the recency-leading index (lost during 0021's table recreate) as a
-- full-table `(captured_at DESC, id DESC)` index so both live-only and
-- `includeDeleted: true` collapsed keyset queries seek in O(log N) without a
-- temp B-tree.
DROP INDEX IF EXISTS idx_captures_recency;
CREATE INDEX idx_captures_recency
  ON captures (captured_at DESC, id DESC);
