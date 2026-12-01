import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCipher, DecryptError } from "../../src/core/crypto.js";

const k1 = { kid: "k1", key: randomBytes(32) };
const k2 = { kid: "k2", key: randomBytes(32) };
const SECRET = "gho_exampleTokenValue123";

describe("p1 credential encryption", () => {
	const cipher = createCipher([k1]);

	it("round-trips with the active key and GCM-sized nonce and tag", () => {
		const rec = cipher.encrypt(SECRET, "src_1");
		expect(rec.kid).toBe("k1");
		expect(rec.nonce).toHaveLength(12);
		expect(rec.tag).toHaveLength(16);
		expect(rec.ciphertext.toString("utf8")).not.toContain(SECRET);
		expect(cipher.decrypt(rec, "src_1")).toBe(SECRET);
	});

	it("fails with the wrong AAD (a ciphertext moved to another source)", () => {
		const rec = cipher.encrypt(SECRET, "src_1");
		expect(() => cipher.decrypt(rec, "src_2")).toThrow(DecryptError);
	});

	it("fails when the tag or the ciphertext is tampered with", () => {
		const rec = cipher.encrypt(SECRET, "src_1");
		const tag = Buffer.from(rec.tag);
		tag[0] = (tag[0] ?? 0) ^ 1;
		expect(() => cipher.decrypt({ ...rec, tag }, "src_1")).toThrow(
			DecryptError,
		);
		const ciphertext = Buffer.from(rec.ciphertext);
		ciphertext[0] = (ciphertext[0] ?? 0) ^ 1;
		expect(() => cipher.decrypt({ ...rec, ciphertext }, "src_1")).toThrow(
			DecryptError,
		);
	});

	it("fails for an unknown key id", () => {
		const rec = createCipher([k2]).encrypt(SECRET, "src_1");
		expect(() => cipher.decrypt(rec, "src_1")).toThrow(DecryptError);
	});

	it("encrypts with the first key and still decrypts with older ones", () => {
		const old = cipher.encrypt(SECRET, "src_1");
		const rotated = createCipher([k2, k1]);
		expect(rotated.encrypt(SECRET, "src_1").kid).toBe("k2");
		expect(rotated.decrypt(old, "src_1")).toBe(SECRET);
	});

	it("never repeats a nonce across 10,000 encryptions", () => {
		const nonces = new Set<string>();
		for (let i = 0; i < 10_000; i++) {
			nonces.add(cipher.encrypt(SECRET, "src_1").nonce.toString("hex"));
		}
		expect(nonces.size).toBe(10_000);
	});

	it("never puts the plaintext or key in an error message", () => {
		const rec = cipher.encrypt(SECRET, "src_1");
		try {
			cipher.decrypt(rec, "src_2");
		} catch (err) {
			expect(String(err)).not.toContain(SECRET);
			expect(String(err)).not.toContain(k1.key.toString("base64"));
		}
	});

	it("refuses an empty key list or a repeated key id", () => {
		expect(() => createCipher([])).toThrow();
		expect(() => createCipher([k1, { ...k2, kid: "k1" }])).toThrow();
	});
});
