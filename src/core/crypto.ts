import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { EncryptionKey } from "../config.js";

const ALGORITHM = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptedRecord {
	kid: string;
	nonce: Buffer;
	ciphertext: Buffer;
	tag: Buffer;
}

// Deliberately vague: the message never says which check failed and never
// carries key material or plaintext.
export class DecryptError extends Error {
	constructor() {
		super("credential could not be decrypted");
		this.name = "DecryptError";
	}
}

export interface Cipher {
	readonly activeKid: string;
	encrypt(plaintext: string, aad: string): EncryptedRecord;
	decrypt(record: EncryptedRecord, aad: string): string;
}

// The first key encrypts; every key in the list can decrypt. Rotation = put
// a new key first, re-encrypt, then drop the old key.
export function createCipher(keys: readonly EncryptionKey[]): Cipher {
	const [active] = keys;
	if (!active) throw new Error("at least one encryption key is required");
	const byKid = new Map<string, Buffer>();
	for (const { kid, key } of keys) {
		if (byKid.has(kid)) throw new Error(`duplicate encryption key id: ${kid}`);
		byKid.set(kid, key);
	}

	return {
		activeKid: active.kid,

		encrypt(plaintext, aad) {
			// A fresh random nonce every time: reusing one with the same key breaks GCM.
			const nonce = randomBytes(NONCE_BYTES);
			const cipher = createCipheriv(ALGORITHM, active.key, nonce, {
				authTagLength: TAG_BYTES,
			});
			cipher.setAAD(Buffer.from(aad, "utf8"));
			const ciphertext = Buffer.concat([
				cipher.update(plaintext, "utf8"),
				cipher.final(),
			]);
			return { kid: active.kid, nonce, ciphertext, tag: cipher.getAuthTag() };
		},

		decrypt(record, aad) {
			const key = byKid.get(record.kid);
			if (!key) throw new DecryptError();
			try {
				const decipher = createDecipheriv(ALGORITHM, key, record.nonce, {
					authTagLength: TAG_BYTES,
				});
				decipher.setAAD(Buffer.from(aad, "utf8"));
				decipher.setAuthTag(record.tag);
				return Buffer.concat([
					decipher.update(record.ciphertext),
					decipher.final(),
				]).toString("utf8");
			} catch {
				throw new DecryptError();
			}
		},
	};
}
