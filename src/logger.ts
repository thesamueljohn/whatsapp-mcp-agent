import { pino, type Logger } from "pino";

export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers['set-cookie']",
  "*.password",
  "*.token",
  "*.access_token",
  "*.refresh_token",
  "*.secret",
  "*.apiKey",
  "*.creds",
  "*.qr",
  "*.encryptionKey",
  "DATA_ENCRYPTION_KEY",
];

export function createLogger(level: string): Logger {
  return pino({ level, redact: { paths: REDACT_PATHS, censor: "[REDACTED]" } });
}
