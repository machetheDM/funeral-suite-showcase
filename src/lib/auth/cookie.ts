/**
 * The session cookie's name, and nothing else.
 *
 * proxy.ts is allowed to import this file. It must not grow a database import:
 * Next 16's own auth guide says proxy does optimistic cookie checks only,
 * because it may be deployed to a CDN and cannot rely on the DAL. Authorization
 * stays in requireActor / withActor. A cookie name is not authorization.
 */
export const SESSION_COOKIE = "fs_session";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function sessionCookieOptions(expiresAt: Date): {
  httpOnly: true;
  secure: boolean;
  sameSite: "lax";
  path: "/";
  expires: Date;
} {
  return {
    httpOnly: true,
    // Off only on local http. A Secure cookie on http://localhost is never
    // stored, so a freshly signed-in session would look like it never existed.
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  };
}
