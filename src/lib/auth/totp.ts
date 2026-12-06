import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Time-based one-time codes (RFC 6238), the six digits an authenticator
 * app shows. Written here rather than taken from a package because it is
 * forty lines of HMAC, and every line of it is a sign-in decision: it is
 * tested against the RFC's own vectors in totp.test.ts.
 *
 * HMAC-SHA-1, thirty-second steps, six digits: the defaults every common
 * app (Google Authenticator, Microsoft Authenticator, Authy, 1Password)
 * reads from the QR without asking. SHA-1 is not a weakness here: HMAC's
 * security does not rest on SHA-1's collision resistance, and RFC 6238
 * names it as the default.
 */

export const STEP_SECONDS = 30;
export const DIGITS = 6;
/**
 * Steps either side of now that are still accepted: a phone's clock a
 * little off, or a code typed just as it turned over. One each way is
 * ninety seconds in all.
 */
export const DRIFT_STEPS = 1;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error("Not base32.");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new secret: 160 random bits, the length RFC 4226 recommends for SHA-1. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The step a moment falls in. */
export function stepAt(at: Date): number {
  return Math.floor(at.getTime() / 1000 / STEP_SECONDS);
}

/** RFC 4226's HOTP for one counter, as a string of `digits` digits. */
export function hotp(secret: Buffer, counter: number, digits: number = DIGITS, algorithm: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, secret).update(message).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** The code an app shows at this moment. */
export function totpAt(secretBase32: string, at: Date): string {
  return hotp(base32Decode(secretBase32), stepAt(at));
}

/**
 * The step the typed code belongs to, or null when it matches none near
 * now. `after` is the last step already used: a code from that step or
 * earlier is refused even if it is still on the screen, so a code works
 * once.
 */
export function matchingStep(secretBase32: string, typed: string, at: Date, after: number | null): number | null {
  const code = typed.replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretBase32);
  const now = stepAt(at);
  let found: number | null = null;
  // Every step in the window is compared, found or not, so a right code
  // and a wrong one take the same time.
  for (let step = now - DRIFT_STEPS; step <= now + DRIFT_STEPS; step += 1) {
    const expected = Buffer.from(hotp(secret, step));
    const same = timingSafeEqual(expected, Buffer.from(code));
    if (same && found === null && (after === null || step > after)) found = step;
  }
  return found;
}

/**
 * What the QR holds: the otpauth address every authenticator app reads.
 * The label is the parlour's name and the person's email, so somebody with
 * two parlours, or a demo and a real one, can tell the codes apart.
 */
export function otpauthUri(secretBase32: string, parlour: string, email: string): string {
  const issuer = `Parlour Suite (${parlour})`;
  const label = encodeURIComponent(`${issuer}:${email}`);
  const params = new URLSearchParams({ secret: secretBase32, issuer, algorithm: "SHA1", digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${params.toString()}`;
}
