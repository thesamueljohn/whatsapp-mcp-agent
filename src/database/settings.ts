import type { Db } from "./db.js";

export interface AppSettings {
  historySyncEnabled: boolean;
  messageRetentionDays: number;
  mediaRetentionHours: number;
  /** When false, drafts are approved automatically at prepare time (owner chose hands-off sending). */
  requireApproval: boolean;
  sendingDisabled: boolean; // emergency kill switch
  maxSendsPerHour: number;
  maxBatchSize: number;
  maxBulkPerDay: number;
  defaultRegion: string;
  /** Turn incoming voice notes into text on this server. */
  voiceTranscription: boolean;
  /** Contacts who never see status posts made through the agent. */
  statusExclude: string[];
}

export const DEFAULT_SETTINGS: AppSettings = {
  historySyncEnabled: false,
  messageRetentionDays: 30,
  mediaRetentionHours: 24,
  requireApproval: true,
  sendingDisabled: false,
  maxSendsPerHour: 20,
  maxBatchSize: 50,
  maxBulkPerDay: 100,
  defaultRegion: "NG",
  voiceTranscription: true,
  statusExclude: [],
};

export class SettingsRepo {
  constructor(private readonly db: Db) {}

  get<K extends keyof AppSettings>(key: K): AppSettings[K] {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as AppSettings[K]) : DEFAULT_SETTINGS[key];
  }

  set<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
    this.db
      .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(key, JSON.stringify(value), Date.now());
  }

  all(): AppSettings {
    const out = { ...DEFAULT_SETTINGS };
    for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[]) (out as Record<string, unknown>)[k] = this.get(k);
    return out;
  }
}
