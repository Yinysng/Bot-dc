import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { Period, RankingMetric } from "./metrics.js";

export interface AnnouncementJob {
  id: number;
  guildId: string;
  metric: RankingMetric;
  period: Period;
  periodStart: number;
  channelId: string;
  status: "pending" | "posted" | "no_winner" | "expired";
}

export interface AnnouncementRecord extends AnnouncementJob {
  messageId: string | null;
  deleteAt: number | null;
}

export interface ExpiredAnnouncement {
  id: number;
  guildId: string;
  channelId: string;
  messageId: string;
}

export interface ActivitySession {
  userId: string;
  label: string;
  startedAt: number;
  endedAt: number | null;
}

export interface WordScore {
  userId: string;
  wordCount: number;
}

export class StatsDatabase {
  private readonly database: DatabaseSync;
  private closed = false;

  constructor(path: string) {
    if (path !== ":memory:") {
      const resolved = resolve(path);
      mkdirSync(dirname(resolved), { recursive: true });
      this.database = new DatabaseSync(resolved);
    } else {
      this.database = new DatabaseSync(path);
    }

    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS activity_sessions (
        id INTEGER PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('game', 'voice')),
        label TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS activity_sessions_period
        ON activity_sessions (guild_id, kind, started_at, ended_at);
      CREATE INDEX IF NOT EXISTS activity_sessions_active
        ON activity_sessions (guild_id, user_id, kind, ended_at);
      CREATE TABLE IF NOT EXISTS word_scores (
        id INTEGER PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        word_count INTEGER NOT NULL CHECK (word_count > 0)
      );
      CREATE INDEX IF NOT EXISTS word_scores_period
        ON word_scores (guild_id, timestamp);
      CREATE TABLE IF NOT EXISTS message_observations (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        last_message_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rank_boards (
        guild_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS excluded_roles (
        guild_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        added_by TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, role_id)
      );
      CREATE TABLE IF NOT EXISTS announcement_channels (
        guild_id TEXT NOT NULL,
        metric TEXT NOT NULL CHECK (metric IN ('game_time', 'games_played', 'voice_time', 'words')),
        channel_id TEXT NOT NULL,
        PRIMARY KEY (guild_id, metric)
      );
      CREATE TABLE IF NOT EXISTS announcement_roles (
        guild_id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notification_role_panels (
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        PRIMARY KEY (guild_id, channel_id),
        UNIQUE (message_id)
      );
      CREATE TABLE IF NOT EXISTS announcements (
        id INTEGER PRIMARY KEY,
        guild_id TEXT NOT NULL,
        metric TEXT NOT NULL CHECK (metric IN ('game_time', 'games_played', 'voice_time', 'words')),
        period TEXT NOT NULL CHECK (period IN ('week', 'month')),
        period_start INTEGER NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'posted', 'no_winner', 'expired')),
        posted_at INTEGER,
        delete_at INTEGER,
        deleted_at INTEGER,
        UNIQUE (guild_id, metric, period, period_start)
      );
      CREATE INDEX IF NOT EXISTS announcements_due_deletion
        ON announcements (status, delete_at, deleted_at);
      CREATE TABLE IF NOT EXISTS announcement_votes (
        message_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        vote INTEGER NOT NULL CHECK (vote IN (-1, 1)),
        PRIMARY KEY (message_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS announcement_checkpoints (
        guild_id TEXT NOT NULL,
        period TEXT NOT NULL CHECK (period IN ('week', 'month')),
        timestamp INTEGER NOT NULL,
        PRIMARY KEY (guild_id, period)
      );
    `);
  }

  getLastHeartbeat(): number | undefined {
    const result = this.database
      .prepare("SELECT value FROM settings WHERE key = 'last_heartbeat'")
      .get() as { value: string } | undefined;
    return result ? Number(result.value) : undefined;
  }

  setHeartbeat(timestamp: number): void {
    this.database
      .prepare(
        "INSERT INTO settings (key, value) VALUES ('last_heartbeat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(String(timestamp));
  }

  closeOpenSessionsAt(timestamp: number): void {
    this.database
      .prepare(
        "UPDATE activity_sessions SET ended_at = MAX(started_at, ?) WHERE ended_at IS NULL",
      )
      .run(timestamp);
  }

  syncSessions(
    guildId: string,
    userId: string,
    kind: "game" | "voice",
    labels: string[],
    timestamp: number,
  ): void {
    const active = this.database
      .prepare(
        "SELECT label FROM activity_sessions WHERE guild_id = ? AND user_id = ? AND kind = ? AND ended_at IS NULL",
      )
      .all(guildId, userId, kind) as Array<{ label: string }>;
    const activeLabels = new Set(active.map((row) => row.label));
    const desiredLabels = new Set(labels.map((label) => label.trim()).filter(Boolean));
    const close = this.database.prepare(
      "UPDATE activity_sessions SET ended_at = MAX(started_at, ?) WHERE guild_id = ? AND user_id = ? AND kind = ? AND label = ? AND ended_at IS NULL",
    );
    const open = this.database.prepare(
      "INSERT INTO activity_sessions (guild_id, user_id, kind, label, started_at) VALUES (?, ?, ?, ?, ?)",
    );

    this.database.exec("BEGIN");
    try {
      for (const label of activeLabels) {
        if (!desiredLabels.has(label)) {
          close.run(timestamp, guildId, userId, kind, label);
        }
      }
      for (const label of desiredLabels) {
        if (!activeLabels.has(label)) {
          open.run(guildId, userId, kind, label, timestamp);
        }
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  recordMessage(
    guildId: string,
    userId: string,
    timestamp: number,
    wordCount: number,
  ): boolean {
    const getLastMessage = this.database.prepare(
      "SELECT last_message_at FROM message_observations WHERE guild_id = ? AND user_id = ?",
    );
    const saveLastMessage = this.database.prepare(
      "INSERT INTO message_observations (guild_id, user_id, last_message_at) VALUES (?, ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET last_message_at = excluded.last_message_at",
    );
    const addScore = this.database.prepare(
      "INSERT INTO word_scores (guild_id, user_id, timestamp, word_count) VALUES (?, ?, ?, ?)",
    );

    this.database.exec("BEGIN");
    try {
      const previous = getLastMessage.get(guildId, userId) as
        | { last_message_at: number }
        | undefined;
      const eligible =
        previous === undefined || timestamp - previous.last_message_at >= 3_000;

      saveLastMessage.run(guildId, userId, timestamp);
      if (eligible && wordCount > 0) {
        addScore.run(guildId, userId, timestamp, wordCount);
      }
      this.database.exec("COMMIT");
      return eligible && wordCount > 0;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  getSessions(
    guildId: string,
    kind: "game" | "voice",
    start: number,
    end: number,
  ): ActivitySession[] {
    const rows = this.database
      .prepare(
        `SELECT user_id AS userId, label, started_at AS startedAt, ended_at AS endedAt
         FROM activity_sessions
         WHERE guild_id = ? AND kind = ? AND started_at < ?
           AND (ended_at IS NULL OR ended_at > ?)`,
      )
      .all(guildId, kind, end, start) as Array<Record<string, SQLOutputValue>>;
    return rows.map((row) => ({
      userId: String(row.userId),
      label: String(row.label),
      startedAt: Number(row.startedAt),
      endedAt: row.endedAt === null ? null : Number(row.endedAt),
    }));
  }

  getWordScores(guildId: string, start: number, end: number): WordScore[] {
    const rows = this.database
      .prepare(
        `SELECT user_id AS userId, SUM(word_count) AS wordCount
         FROM word_scores
         WHERE guild_id = ? AND timestamp >= ? AND timestamp < ?
         GROUP BY user_id`,
      )
      .all(guildId, start, end) as Array<Record<string, SQLOutputValue>>;
    return rows.map((row) => ({
      userId: String(row.userId),
      wordCount: Number(row.wordCount),
    }));
  }

  getGameNames(guildId: string): string[] {
    const result = this.database
      .prepare(
        "SELECT DISTINCT label FROM activity_sessions WHERE guild_id = ? AND kind = 'game' ORDER BY label COLLATE NOCASE",
      )
      .all(guildId) as Array<{ label: string }>;
    return result.map((row) => row.label);
  }

  getBoard(guildId: string): { channelId: string; messageId: string } | undefined {
    return this.database
      .prepare(
        "SELECT channel_id AS channelId, message_id AS messageId FROM rank_boards WHERE guild_id = ?",
      )
      .get(guildId) as { channelId: string; messageId: string } | undefined;
  }

  saveBoard(guildId: string, channelId: string, messageId: string): void {
    this.database
      .prepare(
        "INSERT INTO rank_boards (guild_id, channel_id, message_id) VALUES (?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET channel_id = excluded.channel_id, message_id = excluded.message_id",
      )
      .run(guildId, channelId, messageId);
  }

  addExcludedRole(guildId: string, roleId: string, addedBy: string): boolean {
    const result = this.database
      .prepare(
        "INSERT INTO excluded_roles (guild_id, role_id, added_by, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id, role_id) DO NOTHING",
      )
      .run(guildId, roleId, addedBy, Date.now());
    return Number(result.changes) > 0;
  }

  removeExcludedRole(guildId: string, roleId: string): boolean {
    const result = this.database
      .prepare("DELETE FROM excluded_roles WHERE guild_id = ? AND role_id = ?")
      .run(guildId, roleId);
    return Number(result.changes) > 0;
  }

  getExcludedRoleIds(guildId: string): string[] {
    const rows = this.database
      .prepare("SELECT role_id AS roleId FROM excluded_roles WHERE guild_id = ? ORDER BY added_at")
      .all(guildId) as Array<{ roleId: string }>;
    return rows.map((row) => row.roleId);
  }

  setAnnouncementChannel(
    guildId: string,
    metric: RankingMetric,
    channelId: string,
  ): void {
    this.database
      .prepare(
        "INSERT INTO announcement_channels (guild_id, metric, channel_id) VALUES (?, ?, ?) ON CONFLICT(guild_id, metric) DO UPDATE SET channel_id = excluded.channel_id",
      )
      .run(guildId, metric, channelId);
  }

  removeAnnouncementChannel(guildId: string, metric: RankingMetric): void {
    this.database
      .prepare("DELETE FROM announcement_channels WHERE guild_id = ? AND metric = ?")
      .run(guildId, metric);
  }

  getAnnouncementChannels(
    guildId: string,
  ): Array<{ metric: RankingMetric; channelId: string }> {
    const rows = this.database
      .prepare(
        "SELECT metric, channel_id AS channelId FROM announcement_channels WHERE guild_id = ? ORDER BY metric",
      )
      .all(guildId) as Array<Record<string, SQLOutputValue>>;
    return rows.map((row) => ({
      metric: String(row.metric) as RankingMetric,
      channelId: String(row.channelId),
    }));
  }

  setAnnouncementRole(guildId: string, roleId: string | null): void {
    if (roleId === null) {
      this.database
        .prepare("DELETE FROM announcement_roles WHERE guild_id = ?")
        .run(guildId);
      return;
    }
    this.database
      .prepare(
        "INSERT INTO announcement_roles (guild_id, role_id) VALUES (?, ?) ON CONFLICT(guild_id) DO UPDATE SET role_id = excluded.role_id",
      )
      .run(guildId, roleId);
  }

  getAnnouncementRole(guildId: string): string | undefined {
    const row = this.database
      .prepare("SELECT role_id AS roleId FROM announcement_roles WHERE guild_id = ?")
      .get(guildId) as { roleId: string } | undefined;
    return row?.roleId;
  }

  getNotificationRolePanels(
    guildId: string,
  ): Array<{ channelId: string; messageId: string }> {
    const rows = this.database
      .prepare(
        "SELECT channel_id AS channelId, message_id AS messageId FROM notification_role_panels WHERE guild_id = ?",
      )
      .all(guildId) as Array<Record<string, SQLOutputValue>>;
    return rows.map((row) => ({
      channelId: String(row.channelId),
      messageId: String(row.messageId),
    }));
  }

  getNotificationRolePanelByMessage(
    messageId: string,
  ): { guildId: string; channelId: string } | undefined {
    return this.database
      .prepare(
        "SELECT guild_id AS guildId, channel_id AS channelId FROM notification_role_panels WHERE message_id = ?",
      )
      .get(messageId) as { guildId: string; channelId: string } | undefined;
  }

  saveNotificationRolePanel(
    guildId: string,
    channelId: string,
    messageId: string,
  ): void {
    this.database
      .prepare(
        "INSERT INTO notification_role_panels (guild_id, channel_id, message_id) VALUES (?, ?, ?) ON CONFLICT(guild_id, channel_id) DO UPDATE SET message_id = excluded.message_id",
      )
      .run(guildId, channelId, messageId);
  }

  removeNotificationRolePanel(guildId: string, channelId: string): void {
    this.database
      .prepare(
        "DELETE FROM notification_role_panels WHERE guild_id = ? AND channel_id = ?",
      )
      .run(guildId, channelId);
  }

  queueAnnouncement(
    guildId: string,
    metric: RankingMetric,
    period: Period,
    periodStart: number,
    channelId: string,
  ): void {
    this.database
      .prepare(
        "INSERT INTO announcements (guild_id, metric, period, period_start, channel_id, status) VALUES (?, ?, ?, ?, ?, 'pending') ON CONFLICT(guild_id, metric, period, period_start) DO NOTHING",
      )
      .run(guildId, metric, period, periodStart, channelId);
  }

  getPendingAnnouncements(): AnnouncementJob[] {
    const rows = this.database
      .prepare(
        "SELECT id, guild_id AS guildId, metric, period, period_start AS periodStart, channel_id AS channelId, status FROM announcements WHERE status = 'pending' ORDER BY period_start",
      )
      .all() as Array<Record<string, SQLOutputValue>>;
    return rows.map((row) => ({
      id: Number(row.id),
      guildId: String(row.guildId),
      metric: String(row.metric) as RankingMetric,
      period: String(row.period) as Period,
      periodStart: Number(row.periodStart),
      channelId: String(row.channelId),
      status: "pending",
    }));
  }

  setAnnouncementPosted(
    id: number,
    messageId: string,
    postedAt: number,
    deleteAt: number,
  ): void {
    this.database
      .prepare(
        "UPDATE announcements SET message_id = ?, status = 'posted', posted_at = ?, delete_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(messageId, postedAt, deleteAt, id);
  }

  setAnnouncementStatus(
    id: number,
    status: "no_winner" | "expired",
  ): void {
    this.database
      .prepare("UPDATE announcements SET status = ? WHERE id = ? AND status = 'pending'")
      .run(status, id);
  }

  getAnnouncementsDueForDeletion(now: number): ExpiredAnnouncement[] {
    const rows = this.database
      .prepare(
        "SELECT id, guild_id AS guildId, channel_id AS channelId, message_id AS messageId FROM announcements WHERE status = 'posted' AND delete_at <= ? AND deleted_at IS NULL AND message_id IS NOT NULL",
      )
      .all(now) as Array<Record<string, SQLOutputValue>>;
    return rows.map((row) => ({
      id: Number(row.id),
      guildId: String(row.guildId),
      channelId: String(row.channelId),
      messageId: String(row.messageId),
    }));
  }

  markAnnouncementDeleted(id: number, timestamp: number): void {
    this.database.exec("BEGIN");
    try {
      const message = this.database
        .prepare("SELECT message_id AS messageId FROM announcements WHERE id = ?")
        .get(id) as { messageId: string | null } | undefined;
      this.database
        .prepare("UPDATE announcements SET deleted_at = ? WHERE id = ?")
        .run(timestamp, id);
      if (message?.messageId) {
        this.database
          .prepare("DELETE FROM announcement_votes WHERE message_id = ?")
          .run(message.messageId);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  getAnnouncementByMessageId(messageId: string): AnnouncementRecord | undefined {
    return this.database
      .prepare(
        `SELECT id, guild_id AS guildId, metric, period,
                period_start AS periodStart, channel_id AS channelId,
                message_id AS messageId, status, delete_at AS deleteAt
         FROM announcements WHERE message_id = ?`,
      )
      .get(messageId) as AnnouncementRecord | undefined;
  }

  toggleAnnouncementVote(
    messageId: string,
    userId: string,
    vote: -1 | 1,
  ): void {
    const current = this.database
      .prepare(
        "SELECT vote FROM announcement_votes WHERE message_id = ? AND user_id = ?",
      )
      .get(messageId, userId) as { vote: number } | undefined;
    if (current?.vote === vote) {
      this.database
        .prepare(
          "DELETE FROM announcement_votes WHERE message_id = ? AND user_id = ?",
        )
        .run(messageId, userId);
      return;
    }
    this.database
      .prepare(
        "INSERT INTO announcement_votes (message_id, user_id, vote) VALUES (?, ?, ?) ON CONFLICT(message_id, user_id) DO UPDATE SET vote = excluded.vote",
      )
      .run(messageId, userId, vote);
  }

  getAnnouncementVoteCounts(messageId: string): { up: number; down: number } {
    const row = this.database
      .prepare(
        "SELECT SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END) AS up, SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END) AS down FROM announcement_votes WHERE message_id = ?",
      )
      .get(messageId) as { up: number | null; down: number | null };
    return { up: row.up ?? 0, down: row.down ?? 0 };
  }

  getAnnouncementCheckpoint(guildId: string, period: Period): number | undefined {
    const row = this.database
      .prepare(
        "SELECT timestamp FROM announcement_checkpoints WHERE guild_id = ? AND period = ?",
      )
      .get(guildId, period) as { timestamp: number } | undefined;
    return row?.timestamp;
  }

  setAnnouncementCheckpoint(
    guildId: string,
    period: Period,
    timestamp: number,
  ): void {
    this.database
      .prepare(
        "INSERT INTO announcement_checkpoints (guild_id, period, timestamp) VALUES (?, ?, ?) ON CONFLICT(guild_id, period) DO UPDATE SET timestamp = excluded.timestamp",
      )
      .run(guildId, period, timestamp);
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }
}
