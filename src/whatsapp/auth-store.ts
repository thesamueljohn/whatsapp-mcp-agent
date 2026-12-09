import { BufferJSON, initAuthCreds, proto } from "baileys";
import type { AuthenticationCreds, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from "baileys";
import type { Db } from "../database/db.js";
import type { Cipher } from "../security/crypto.js";

export interface SqliteAuthState {
  state: { creds: AuthenticationCreds; keys: SignalKeyStore };
  saveCreds: () => Promise<void>;
  clear: () => void;
  hasCreds: () => boolean;
}

const CREDS = "creds";

/**
 * Baileys auth state in SQLite. Every record (creds + all Signal key types, including the v7
 * lid-mapping / device-list / tctoken types) is AES-256-GCM encrypted, with AAD binding the
 * ciphertext to its (type,id) so rows cannot be swapped.
 */
export function createSqliteAuthState(db: Db, cipher: Cipher): SqliteAuthState {
  const aad = (type: string, id: string) => `wa_auth:${type}:${id}`;
  const encode = (v: unknown, type: string, id: string) =>
    cipher.encrypt(JSON.stringify(v, BufferJSON.replacer), aad(type, id));
  const decode = (enc: string, type: string, id: string) =>
    JSON.parse(cipher.decryptString(enc, aad(type, id)), BufferJSON.reviver);

  const getRow = db.prepare("SELECT value_enc FROM wa_auth WHERE type = ? AND id = ?");
  const putRow = db.prepare(
    "INSERT INTO wa_auth (type, id, value_enc, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at",
  );
  const delRow = db.prepare("DELETE FROM wa_auth WHERE type = ? AND id = ?");

  const stored = getRow.get(CREDS, CREDS) as { value_enc: string } | undefined;
  const creds: AuthenticationCreds = stored ? decode(stored.value_enc, CREDS, CREDS) : initAuthCreds();

  const writeSet = db.transaction((data: SignalDataSet) => {
    const now = Date.now();
    for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
      const entries = data[type] ?? {};
      for (const id of Object.keys(entries)) {
        const value = entries[id];
        if (value === null || value === undefined) delRow.run(type, id);
        else putRow.run(type, id, encode(value, type, id), now);
      }
    }
  });

  const keys: SignalKeyStore = {
    get: async (type, ids) => {
      const out: { [id: string]: SignalDataTypeMap[typeof type] } = {};
      for (const id of ids) {
        const row = getRow.get(type, id) as { value_enc: string } | undefined;
        if (!row) continue;
        let value = decode(row.value_enc, type, id);
        if (type === "app-state-sync-key" && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
        out[id] = value;
      }
      return out;
    },
    set: async (data) => {
      writeSet(data);
    },
    clear: async () => {
      db.prepare("DELETE FROM wa_auth WHERE type != ?").run(CREDS);
    },
  };

  return {
    state: { creds, keys },
    saveCreds: async () => {
      putRow.run(CREDS, CREDS, encode(creds, CREDS, CREDS), Date.now());
    },
    clear: () => void db.prepare("DELETE FROM wa_auth").run(),
    hasCreds: () => getRow.get(CREDS, CREDS) !== undefined,
  };
}
