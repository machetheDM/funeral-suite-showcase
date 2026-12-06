import { NextRequest, NextResponse } from "next/server";
import { MEMBER_SESSION_COOKIE, SESSION_COOKIE } from "@/lib/auth/cookie";
import { staffSignInFor } from "@/lib/field/sign-in";
import { memberSignInFor } from "@/lib/member-access";
import { officeHostsFrom, routeForHost, SITE_HEADER } from "@/lib/parlour-site";
import { newNonce, NONCE_HEADER, pagePolicy } from "@/lib/security-headers";

/**
 * Every request that reaches a page gets a fresh nonce and the script
 * policy that names it, on the way in (Next reads the nonce from the
 * request's policy and puts it on its own scripts; the layout reads
 * NONCE_HEADER for ours, so one a visitor sent in is always replaced) and
 * on the way out (the browser enforces it).
 * src/lib/security-headers.ts says what that stops. A redirect carries no
 * page, so it needs neither.
 */
function passOn(headers: Headers, answer: (init: { request: { headers: Headers } }) => NextResponse): NextResponse {
  const nonce = newNonce();
  const policy = pagePolicy(nonce, process.env.NODE_ENV === "development");
  headers.set(NONCE_HEADER, nonce);
  headers.set("content-security-policy", policy);
  const response = answer({ request: { headers } });
  response.headers.set("content-security-policy", policy);
  return response;
}

/**
 * Optimistic cookie check only.
 *
 * Next 16 may deploy proxy to a CDN, so this file must not import Prisma, the
 * DAL, or anything that decides what a parlour can see. A present cookie is
 * not proof of a valid session — requireActor is. Missing cookie → login.
 * That is the whole job.
 *
 * It does not send a request with a cookie away from /login. It used to, and
 * a cookie whose session had ended (signed in on another device, sign-in
 * ended by the owner, a re-seeded demo) then looped for ever: every page
 * sent it to /login, and this sent it back. Only something that can read the
 * session can tell a stale cookie from a live one, so the sign-in page does
 * that itself.
 *
 * Before any of that, it asks whether the request is for the office at all.
 * A parlour's own domain gets its own pages and nothing else
 * (src/lib/parlour-site.ts says why). That is a decision about the host
 * name, not about any parlour's data: the page itself asks the database
 * whose domain it is.
 */
export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  const route = routeForHost({
    host: request.headers.get("host") ?? request.nextUrl.host,
    pathname,
    search,
    officeHosts: officeHostsFrom(process.env.OFFICE_HOSTS),
  });
  if (route.kind === "site") {
    const headers = new Headers(request.headers);
    headers.set(SITE_HEADER, "1");
    // Next serves a rewrite in place only when its origin matches the one
    // the server itself was started on; any other origin is fetched as a
    // fresh request, which arrives as the office and is sent to /login. The
    // image listens on 0.0.0.0 and they match. `next start -H 127.0.0.1`
    // does not, so check this locally with -H 0.0.0.0.
    return passOn(headers, (init) => NextResponse.rewrite(new URL(route.rewrite, request.url), init));
  }
  if (route.kind === "asset") return passOn(new Headers(request.headers), (init) => NextResponse.next(init));
  if (route.kind === "to-office") return NextResponse.redirect(route.url);
  if (route.kind === "to-front") return NextResponse.redirect(route.url);

  // The office. The site marker means nothing here, and a visitor who sends
  // it does not get to decide how the page is drawn.
  const headers = new Headers(request.headers);
  headers.delete(SITE_HEADER);

  // A member's own pages are a separate door. The staff cookie never opens
  // them and the member's cookie never opens anything else (it is not even
  // sent outside /my). With no member cookie, a member is sent to their own
  // sign-in, never to the office's. The same rule as below: a cookie that
  // is present but ended is for the page to find, not for this.
  if (pathname === "/my" || pathname.startsWith("/my/")) {
    // The member's own worker is let through for the reason the office's
    // is below: a browser refuses a worker script that arrives behind a
    // redirect, and it is fetched again with no cookie at all.
    const open =
      pathname === "/my/sign-in" ||
      pathname === "/my/enrol" ||
      pathname === "/my/manifest.webmanifest" ||
      pathname === "/my/sw.js" ||
      // The parlour's logo, drawn on the sign-in before the PIN. The phone's
      // enrolment says whose; it names nobody (src/app/my/logo/route.ts).
      pathname === "/my/logo" ||
      // The worker fetches it when it installs, and a member's session may
      // have ended by then. It names nobody and reads nothing.
      pathname === "/my/offline";
    if (!open && !request.cookies.has(MEMBER_SESSION_COOKIE)) {
      // Only the inbox, Payments and the membership card are returned to:
      // a notification and the home-screen icon's shortcuts lead there.
      // Nothing a request says decides where a member is sent: the sign-in
      // page reads one fixed word, and memberReturnPath turns anything else
      // into /my.
      return NextResponse.redirect(new URL(memberSignInFor(pathname), request.url));
    }
    return passOn(headers, (init) => NextResponse.next(init));
  }

  const hasSession = request.cookies.has(SESSION_COOKIE);
  // The second step's page is part of signing in: it is reached with the
  // half cookie (src/lib/auth/second-step.ts), never with a session.
  const isLogin = pathname === "/login" || pathname === "/login/second-step" || pathname === "/login/second-step/set-up";
  // The QR on a certificate is read by someone who has the paper and no
  // account. Letting that path through is still a cookie check, not a
  // decision about what the paper says — the lookup returns one snapshot.
  const isVerify = pathname.startsWith("/verify/");
  // The family tribute link is read by someone who has the link and no
  // account. Letting that path through is still a cookie check. The lookup
  // returns one frozen page.
  const isTribute = pathname.startsWith("/tribute/");
  // The install files are not parlour data. Redirecting them would hand the
  // browser the login HTML instead of the manifest and the worker, and the
  // desktop window could not be offered.
  // The tablet's worker and manifest likewise (src/lib/field/worker.ts).
  const isInstallFile =
    pathname === "/sw.js" ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/field/sw.js" ||
    pathname === "/field/manifest.webmanifest";
  // The uptime check has no account. The page says only whether the
  // database answered, and reads no parlour's rows.
  const isHealthCheck = pathname === "/healthz";
  // Meta has no account either. What stands for one is the signature over
  // the body, checked by the route itself before anything is read
  // (src/app/whatsapp/webhook/route.ts); this is still only a cookie check.
  const isWhatsAppWebhook = pathname === "/whatsapp/webhook";
  // A payment provider has no account either: its notice is signed over
  // the body and checked by the route (src/lib/payments/notice.ts). The
  // demonstration provider's page stands where a real provider's own page
  // would, off our sign-in, and opens only with a checkout signed here.
  const isPaymentProvider = pathname.startsWith("/pay/notice/") || pathname === "/pay/demonstration";

  if (!hasSession && !isLogin && !isVerify && !isTribute && !isInstallFile && !isHealthCheck && !isWhatsAppWebhook && !isPaymentProvider) {
    // The tablet's run comes back to the run once signed in. Nothing the
    // request carries decides that: staffSignInFor knows one page.
    return NextResponse.redirect(new URL(staffSignInFor(pathname), request.url));
  }
  return passOn(headers, (init) => NextResponse.next(init));
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.png$).*)"],
};
