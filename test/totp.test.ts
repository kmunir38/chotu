import { describe, expect, it } from "vitest";
import { createTotpSecret, decryptSecret, encryptSecret, hashRecoveryCode, totpCode, verifyTotp } from "../server/auth/totp.js";

describe("TOTP and encrypted secrets", () => {
  it("verifies current codes and rejects malformed tokens", () => {
    const secret = createTotpSecret(); const now = 1_789_270_000_000;
    expect(verifyTotp(secret, totpCode(secret, now), now)).toBe(true);
    expect(verifyTotp(secret, "123", now)).toBe(false);
  });
  it("encrypts secrets with authenticated encryption", () => {
    const key = "a-secure-test-key-that-is-long-enough"; const encrypted = encryptSecret("TOPSECRET", key);
    expect(encrypted).not.toContain("TOPSECRET"); expect(decryptSecret(encrypted, key)).toBe("TOPSECRET");
    expect(hashRecoveryCode("ABCD-EF12", key)).toBe(hashRecoveryCode("abcdef12", key));
  });
});
