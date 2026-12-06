/**
 * The authenticator codes, against RFC 6238's and RFC 4226's own vectors.
 *
 *   npx tsx --test src/lib/auth/totp.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { base32Decode, base32Encode, hotp, matchingStep, newTotpSecret, otpauthUri, stepAt, totpAt } from "./totp";

// RFC 6238 Appendix B: the SHA-1 seed is the ASCII "12345678901234567890".
const RFC_SEED = Buffer.from("12345678901234567890", "ascii");

describe("the codes an authenticator app shows", () => {
  it("match RFC 4226's HOTP values for the first ten counters", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    expected.forEach((code, counter) => assert.equal(hotp(RFC_SEED, counter), code));
  });

  it("match RFC 6238's eight-digit SHA-1 values at its six test times", () => {
    const vectors: Array<[number, string]> = [
      [59, "94287082"],
      [1111111109, "07081804"],
      [1111111111, "14050471"],
      [1234567890, "89005924"],
      [2000000000, "69279037"],
      [20000000000, "65353130"],
    ];
    for (const [seconds, code] of vectors) assert.equal(hotp(RFC_SEED, stepAt(new Date(seconds * 1000)), 8), code);
  });

  it("are the six-digit form of the same thing an app reads from the QR", () => {
    const secret = base32Encode(RFC_SEED);
    assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    assert.equal(totpAt(secret, new Date(59_000)), "287082");
  });
});

describe("base32, the form the secret is typed in", () => {
  it("reads back what it wrote, whatever the length", () => {
    for (let n = 0; n < 25; n += 1) {
      const bytes = Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + n) & 255));
      assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
    }
  });

  it("forgives spaces, dashes and small letters, as a person copies it", () => {
    assert.deepEqual(base32Decode("gezd gnbv-gy3t"), base32Decode("GEZDGNBVGY3T"));
  });

  it("is 160 bits for a new secret", () => {
    assert.equal(base32Decode(newTotpSecret()).length, 20);
    assert.notEqual(newTotpSecret(), newTotpSecret());
  });
});

describe("a typed code", () => {
  const secret = base32Encode(RFC_SEED);
  const at = new Date(1_234_567_890_000);
  const now = stepAt(at);

  it("is accepted at the current step", () => {
    assert.equal(matchingStep(secret, totpAt(secret, at), at, null), now);
  });

  it("is accepted from one step either side, for a phone whose clock is a little off", () => {
    assert.equal(matchingStep(secret, totpAt(secret, new Date(at.getTime() - 30_000)), at, null), now - 1);
    assert.equal(matchingStep(secret, totpAt(secret, new Date(at.getTime() + 30_000)), at, null), now + 1);
  });

  it("is refused from two steps away", () => {
    assert.equal(matchingStep(secret, totpAt(secret, new Date(at.getTime() - 60_000)), at, null), null);
  });

  it("works once: the same code, or an older one, is refused after it was used", () => {
    const code = totpAt(secret, at);
    assert.equal(matchingStep(secret, code, at, now), null);
    assert.equal(matchingStep(secret, totpAt(secret, new Date(at.getTime() - 30_000)), at, now), null);
  });

  it("is refused when it is not six digits, whatever else it is", () => {
    for (const typed of ["", "12345", "1234567", "abcdef", "12 34 5"]) assert.equal(matchingStep(secret, typed, at, null), null);
  });

  it("may be typed with a space in the middle, as some apps show it", () => {
    const code = totpAt(secret, at);
    assert.equal(matchingStep(secret, `${code.slice(0, 3)} ${code.slice(3)}`, at, null), now);
  });
});

describe("the address the QR holds", () => {
  it("names the parlour and the person, and the defaults every app reads", () => {
    const uri = otpauthUri("GEZDGNBV", "Mmapula Memorial", "owner@example.invalid");
    assert.match(uri, /^otpauth:\/\/totp\/Parlour%20Suite%20\(Mmapula%20Memorial\)%3Aowner%40example\.invalid\?/);
    const params = new URL(uri).searchParams;
    assert.equal(params.get("secret"), "GEZDGNBV");
    assert.equal(params.get("digits"), "6");
    assert.equal(params.get("period"), "30");
  });
});
