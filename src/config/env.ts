import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_BASE_URL: z
    .string()
    .url()
    .transform((v) => v.replace(/\/+$/, "")),
  DATA_DIR: z.string().min(1).default("./data"),
  DATA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes, base64-encoded"),
  /** One-time secret that lets the owner enrol the first TOTP/passkey. Ignored once credentials exist. */
  OWNER_SETUP_TOKEN: z.string().min(24).optional(),
  /** Hosts whose OAuth Client ID Metadata Documents we will fetch (SSRF guard). */
  CIMD_ALLOWED_HOSTS: z
    .string()
    .default("claude.ai,claude.com")
    .transform((v) => v.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)),
  FFMPEG_PATH: z.string().min(1).default("ffmpeg"),
  /** Local voice-note transcription (whisper.cpp). Off unless the program and model file exist. */
  WHISPER_PATH: z.string().min(1).default("whisper-cli"),
  WHISPER_MODEL: z.string().optional(),
  WHISPER_LANGUAGE: z.string().regex(/^([a-z]{2}|auto)$/).default("en"),
  /** The only folder on this PC files can be sent from. Defaults to Documents/WhatsApp Outbox. */
  OUTBOX_DIR: z.string().min(1).optional(),
  /** Text to speech (Piper). Off unless the program and a voice file exist. */
  PIPER_PATH: z.string().min(1).default("piper"),
  PIPER_MODEL: z.string().optional(),
  /** Transcription is skipped, not attempted, when less memory than this is free. */
  WHISPER_MIN_FREE_MB: z.coerce.number().int().min(0).max(4096).default(400),
  /** Secret ntfy topic URL for alerts to the owner's phone. Off when unset. */
  NTFY_URL: z.string().url().startsWith("https://").optional(),
  MAX_UPLOAD_MB: z.coerce.number().min(1).max(64).default(16),
  /** Local UI development only: replaces WhatsApp with a fake transport. Refused in production. */
  DEV_MOCK_WHATSAPP: z.enum(["0", "1"]).default("0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const env = parsed.data;
  if (env.NODE_ENV === "production" && !env.PUBLIC_BASE_URL.startsWith("https://")) {
    throw new Error("Invalid environment configuration: PUBLIC_BASE_URL must be https in production");
  }
  if (env.NODE_ENV === "production" && env.DEV_MOCK_WHATSAPP === "1") throw new Error("Invalid environment configuration: DEV_MOCK_WHATSAPP is not allowed in production");
  return env;
}
