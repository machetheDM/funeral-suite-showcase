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
    return typeof payload.t === "string" ? payload.t : null;
  } catch {
    return null;
  }
}
