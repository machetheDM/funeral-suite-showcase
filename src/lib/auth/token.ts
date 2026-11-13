import { createHash, randomBytes } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { loadEnvOnce } from "@/lib/env";
import { SESSION_TTL_MS } from "./cookie";

/**
 * The cookie is a jose-signed JWT wrapping a random token. The database stores
 * SHA-256 of that token, never the token itself.
 *
 * Without the signature, anyone who can set a cookie could present a guessed
 * hash. Without the hash, a dump of Session is a pile of working cookies.
 */

function sessionSecret(): Uint8Array {
  loadEnvOnce();
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "SESSION_SECRET is missing or shorter than 32 characters. " +
        "Copy .env.example to .env for local development.",
    );
  }
  return new TextEncoder().encode(secret);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newSessionToken(): { token: string; tokenHash: string; expiresAt: Date } {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
  };
}

export async function signSessionCookie(token: string, expiresAt: Date): Promise<string> {
  return new SignJWT({ t: token })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(sessionSecret());
}

export async function readSessionToken(cookie: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(cookie, sessionSecret(), {
      algorithms: ["HS256"],
    });
    // A member's cookie carries an audience; a staff cookie never does. Its
    // token would find no Session row anyway, but it is refused here first.
    if (payload.aud !== undefined) return null;
    return typeof payload.t === "string" ? payload.t : null;
  } catch {
    return null;
  }
}

/**
 * The member app's two cookies are signed with the same secret as staff
 * sessions, so each carries an audience and is read only for that one. A
 * staff cookie cannot be presented as a member's, a phone's cookie cannot be
 * presented as a signed-in session, and neither the other way round.
 */
export type MemberTokenAudience = "fs:member-session" | "fs:member-device";

export function newMemberToken(ttlMs: number, now: Date = new Date()): {
  token: string;
  tokenHash: string;
  expiresAt: Date;
} {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashToken(token), expiresAt: new Date(now.getTime() + ttlMs) };
}

export async function signMemberCookie(
  token: string,
  expiresAt: Date,
  audience: MemberTokenAudience,
): Promise<string> {
  return new SignJWT({ t: token })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setAudience(audience)
    .setExpirationTime(expiresAt)
    .sign(sessionSecret());
}

export async function readMemberToken(
  cookie: string,
  audience: MemberTokenAudience,
): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(cookie, sessionSecret(), {
      algorithms: ["HS256"],
      audience,
    });
    return typeof payload.t === "string" ? payload.t : null;
  } catch {
    return null;
  }
}
