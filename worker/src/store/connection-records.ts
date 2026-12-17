// The providers' bank connections (Enable Banking session IDs, TrueLayer token records) in
// D1's connection_records table. D1 always reads its latest write; KV can serve an outdated
// value for up to a minute in another location, which could make a sync miss a bank
// connected moments before, or reuse a TrueLayer refresh token already replaced.
import type { RecordStore } from "../providers/types";

export function connectionRecords(db: D1Database): RecordStore {
  return {
    async get(name) {
      return (await db.prepare("SELECT value FROM connection_records WHERE name = ?").bind(name).first<{ value: string }>())?.value ?? null;
    },
    async put(name, value) {
      await db.prepare("INSERT INTO connection_records (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value")
        .bind(name, value).run();
    },
    async delete(name) {
      await db.prepare("DELETE FROM connection_records WHERE name = ?").bind(name).run();
    },
    async take(name) {
      return (await db.prepare("DELETE FROM connection_records WHERE name = ? RETURNING value").bind(name).first<{ value: string }>())?.value ?? null;
    },
    async list(prefix, limit) {
      // Names in [prefix, prefix + U+FFFF): a prefix match with no LIKE wildcards.
      const { results } = await db
        .prepare("SELECT name, value FROM connection_records WHERE name >= ?1 AND name < ?2 ORDER BY name LIMIT ?3")
        .bind(prefix, `${prefix}\uffff`, limit)
        .all<{ name: string; value: string }>();
      return results;
    },
  };
}
