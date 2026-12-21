/**
 * Fork migration: add the custom node columns (source_type, source_path) to nodes.
 *
 * A nodes.db built by upstream n8n-mcp has no such columns. File-based databases
 * do not re-run schema.sql at startup, and when a script does run schema.sql
 * against an existing database, CREATE TABLE IF NOT EXISTS skips the nodes table
 * while CREATE INDEX idx_source_type then fails on the missing column. Running
 * this first upgrades the table in place. Idempotent; a no-op once both columns
 * exist or when the nodes table does not exist yet.
 */

import { DatabaseAdapter } from '../database-adapter';

/** Returns true if a column was added. */
export function migrateCustomSourceColumns(db: DatabaseAdapter): boolean {
  const columns = (db.prepare('PRAGMA table_info(nodes)').all() ?? []) as Array<{ name: string }>;
  if (columns.length === 0) return false;

  const names = new Set(columns.map((column) => column.name));
  let changed = false;
  if (!names.has('source_type')) {
    db.exec(
      "ALTER TABLE nodes ADD COLUMN source_type TEXT DEFAULT 'official' CHECK(source_type IN ('official', 'community', 'custom'))"
    );
    changed = true;
  }
  if (!names.has('source_path')) {
    db.exec('ALTER TABLE nodes ADD COLUMN source_path TEXT');
    changed = true;
  }
  if (changed) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_source_type ON nodes(source_type)');
  }
  return changed;
}
