import argon2 from "argon2";

/**
 * Password hashing. Argon2id, never a fast hash.
 *
 * A fast hash (md5, sha256, bcrypt at cost 4) is how a dumped User table
 * becomes a pile of working passwords. Argon2id is the one the Next 16 auth
 * guide names, and the one User.passwordHash was documented as.
 */

/** Twelve characters. Shorter is refused before it is hashed. */
export const MIN_PASSWORD_LENGTH = 12;

export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    // A malformed hash is a failed login, not a thrown 500 that tells an
    // attacker the row exists and is damaged.
    return false;
  }
}

let dummyHash: Promise<string> | undefined;

/**
 * A real argon2id hash of a password that is never accepted.
 *
 * Unknown-email logins still run a verify against this so the timing looks
 * like a known email with a wrong password. Skipping it is how you leak
 * whether an address is on the book.
 */
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= argon2.hash("timing-dummy-not-a-real-password", {
    type: argon2.argon2id,
  });
  return dummyHash;
}
