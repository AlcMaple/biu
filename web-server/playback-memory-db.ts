import type { DatabaseSync } from "node:sqlite";

import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

import type { WebPlaybackClient, WebPlaybackUpdate } from "../shared/web-playback-memory.js";

export class PlaybackMemoryDatabase {
  private readonly db: DatabaseSync;
  private readonly lookup;
  private readonly save;
  private readonly forget;
  private readonly importRecord;

  constructor(filename: string) {
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) throw new Error("线路记忆需要 Node.js 22.13+，或启用 --experimental-sqlite 的 Node.js 22.12");
    if (filename !== ":memory:") mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new sqlite.DatabaseSync(filename);
    try {
      if (filename !== ":memory:") chmodSync(filename, 0o600);
      this.db.exec(`
        PRAGMA busy_timeout = 100;
        CREATE TABLE IF NOT EXISTS playback_memory (
          mid TEXT NOT NULL,
          client TEXT NOT NULL,
          track_key TEXT NOT NULL,
          host TEXT,
          PRIMARY KEY (mid, client, track_key)
        ) WITHOUT ROWID;
      `);
      this.lookup = this.db.prepare("SELECT host FROM playback_memory WHERE mid = ? AND client = ? AND track_key = ?");
      this.save = this.db.prepare(`
        INSERT INTO playback_memory (mid, client, track_key, host) VALUES (?, ?, ?, ?)
        ON CONFLICT (mid, client, track_key) DO UPDATE SET host = excluded.host
      `);
      // 置空后保留键，避免另一台设备导入旧记录时恢复已被淘汰的线路。
      this.forget = this.db.prepare(
        "UPDATE playback_memory SET host = NULL WHERE mid = ? AND client = ? AND track_key = ? AND host = ?",
      );
      this.importRecord = this.db.prepare(
        "INSERT OR IGNORE INTO playback_memory (mid, client, track_key, host) VALUES (?, ?, ?, ?)",
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  preferredHost(mid: string, client: WebPlaybackClient, key: string) {
    const host = this.lookup.get(mid, client, key)?.host;
    return typeof host === "string" ? host : undefined;
  }

  apply(mid: string, client: WebPlaybackClient, update: WebPlaybackUpdate) {
    if (update.action === "played") {
      this.save.run(mid, client, update.key, update.host);
    } else if (update.action === "forget") {
      this.forget.run(mid, client, update.key, update.host);
    } else if (update.action === "import") {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const { key, host } of update.records) this.importRecord.run(mid, client, key, host);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  close() {
    this.db.close();
  }
}

export function openPlaybackMemory(filename: string) {
  try {
    return new PlaybackMemoryDatabase(filename);
  } catch (error) {
    console.warn("[playback-memory] unable to open SQLite", error);
    return undefined;
  }
}
