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

/**
 * The member app's two cookies. Both are kept to /my, so a staff page is never
 * sent them and a member's phone never carries anything a staff route reads.
 * fs_session never opens /my, and these never open anything else.
 *
 *   fs_member_device  the enrolled phone. Long-lived, and useless without the
 *                     PIN: it only says "this browser was enrolled".
 *   fs_member_session what the PIN opens. Short, and not renewed while it is
 *                     used: a page cannot set a cookie, and a family phone is
 *                     often passed around, so the PIN is asked for again.
 */
export const MEMBER_SESSION_COOKIE = "fs_member_session";
export const MEMBER_DEVICE_COOKIE = "fs_member_device";
export const MEMBER_COOKIE_PATH = "/my";

export const MEMBER_SESSION_TTL_MS = 30 * 60_000;
/** A new code from the office ends a phone sooner. So does the office. */
export const MEMBER_DEVICE_TTL_MS = 180 * 24 * 60 * 60 * 1000;

export function memberCookieOptions(expiresAt: Date): {
  httpOnly: true;
  secure: boolean;
  // lax, not strict: a link to /my/sign-in opened from WhatsApp is a
  // cross-site navigation, and strict would arrive without the device cookie
  // and ask an enrolled phone to enrol again.
  sameSite: "lax";
  path: typeof MEMBER_COOKIE_PATH;
  expires: Date;
} {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: MEMBER_COOKIE_PATH,
    expires: expiresAt,
  };
}
