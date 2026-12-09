import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

/** Normalises user input to E.164 (e.g. "0803 123 4567" -> "+2348031234567" with default region NG). */
export function normalizePhone(input: string, defaultRegion: CountryCode = "NG"): string | null {
  const cleaned = input.trim();
  if (!/^[+\d][\d\s().-]{5,}$/.test(cleaned)) return null;
  const parsed = parsePhoneNumberFromString(cleaned, defaultRegion);
  return parsed?.isValid() ? parsed.number : null;
}

export function e164ToJid(e164: string): string {
  return `${e164.replace(/^\+/, "")}@s.whatsapp.net`;
}

export function jidToE164(jid: string): string | null {
  const m = /^(\d{6,15})(?::\d+)?@s\.whatsapp\.net$/.exec(jid);
  return m ? `+${m[1]}` : null;
}

export const isGroupJid = (jid: string) => jid.endsWith("@g.us");
