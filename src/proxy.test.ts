/**
 * Optimistic cookie check in proxy.ts.
 *
 * These call the function with a NextRequest, and assert the matcher with
 * Next's testing helper. They do not start a Next server and do not prove
 * the login form — that is `npm run smoke:login`. A present cookie is still
 * not a valid session — that is requireActor, tested in auth.test.ts.
 *
 *   npx tsx --test src/proxy.test.ts
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
// Next 16 renamed the file convention to proxy.ts; the testing export is
// still named Middleware. Without this assertion the matcher is untested
// config that can exclude /login (or include favicon) without anyone noticing.
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { MEMBER_DEVICE_COOKIE, MEMBER_SESSION_COOKIE, SESSION_COOKIE } from "@/lib/auth/cookie";
import { proxy, config } from "./proxy";

function request(path: string, cookieValue?: string): NextRequest {
  const headers = new Headers();
  if (cookieValue !== undefined) {
    headers.set("cookie", `${SESSION_COOKIE}=${cookieValue}`);
  }
  return new NextRequest(new URL(path, "http://localhost:3000"), { headers });
}

function redirectedTo(response: Response): string | null {
  const location = response.headers.get("location");
  return location ? new URL(location).pathname : null;
}

function matcherHits(url: string): boolean {
  return unstable_doesMiddlewareMatch({ config, url });
}

describe("proxy is an optimistic cookie check", () => {
  it("redirects a request with no session cookie to /login", () => {
    const response = proxy(request("/"));
    assert.equal(response.status, 307);
    assert.equal(redirectedTo(response), "/login");
  });

  it("lets /login through when there is no session cookie", () => {
    const response = proxy(request("/login"));
    assert.equal(redirectedTo(response), null);
  });

  it("lets the second step at sign-in through when there is no session cookie", () => {
    assert.equal(redirectedTo(proxy(request("/login/second-step"))), null);
    assert.equal(redirectedTo(proxy(request("/login/second-step/set-up"))), null);
  });

  it("lets a certificate verify link through when there is no session cookie", () => {
    const response = proxy(request("/verify/abc"));
    assert.equal(redirectedTo(response), null);
  });

  it("lets a family tribute link through when there is no session cookie", () => {
    const response = proxy(request("/tribute/abc"));
    assert.equal(redirectedTo(response), null);
  });

  it("lets the uptime check through when there is no session cookie, and nothing under it", () => {
    assert.equal(redirectedTo(proxy(request("/healthz"))), null);
    assert.equal(redirectedTo(proxy(request("/healthz/anything"))), "/login");
  });

  it("lets Meta's WhatsApp webhook through with no cookie, which the route checks by signature, and nothing beside it", () => {
    assert.equal(redirectedTo(proxy(request("/whatsapp/webhook"))), null);
    assert.equal(redirectedTo(proxy(request("/whatsapp/webhook/anything"))), "/login");
    assert.equal(redirectedTo(proxy(request("/whatsapp"))), "/login");
  });

  it("lets a payment provider's signed notice and the demonstration provider's page through with no cookie, and nothing else under /pay", () => {
    assert.equal(redirectedTo(proxy(request("/pay/notice/demonstration/11111111-1111-4111-8111-111111111111"))), null);
    assert.equal(redirectedTo(proxy(request("/pay/demonstration"))), null);
    assert.equal(redirectedTo(proxy(request("/pay"))), "/login");
    assert.equal(redirectedTo(proxy(request("/pay/demonstration/anything"))), "/login");
  });

  it("lets the install manifest and worker through when there is no session cookie", () => {
    assert.equal(redirectedTo(proxy(request("/manifest.webmanifest"))), null);
    assert.equal(redirectedTo(proxy(request("/sw.js"))), null);
  });

  it("lets the tablet's worker and manifest through, and nothing else under /field", () => {
    assert.equal(redirectedTo(proxy(request("/field/sw.js"))), null);
    assert.equal(redirectedTo(proxy(request("/field/manifest.webmanifest"))), null);
    assert.equal(redirectedTo(proxy(request("/field"))), "/login");
    assert.equal(redirectedTo(proxy(request("/field/run"))), "/login");
    assert.equal(redirectedTo(proxy(request("/field/sync"))), "/login");
  });

  it("sends the tablet's run to a sign-in that comes back to it, and nothing else", () => {
    const back = (path: string) => proxy(request(path)).headers.get("location");
    assert.equal(back("/field"), "http://localhost:3000/login?then=field");
    assert.equal(back("/field/run"), "http://localhost:3000/login");
    assert.equal(back("/cases"), "http://localhost:3000/login");
    assert.equal(back("/?then=field"), "http://localhost:3000/login");
  });

  it("lets /login through with a session cookie, so a stale cookie cannot loop for ever", () => {
    // Garbage on purpose: proxy must not validate the token. A CDN cannot.
    // It used to send this to "/", which sent it straight back to /login.
    // The sign-in page reads the session and decides.
    const response = proxy(request("/login", "not-a-real-session"));
    assert.equal(redirectedTo(response), null);
  });

  it("lets a request with a session cookie through to somewhere other than /login", () => {
    const response = proxy(request("/", "not-a-real-session"));
    assert.equal(redirectedTo(response), null);
  });
});

describe("proxy, on a parlour's own domain", () => {
  const OFFICE = "parlour-suite.example.azurecontainerapps.io";
  let before: string | undefined;
  beforeEach(() => {
    before = process.env.OFFICE_HOSTS;
    process.env.OFFICE_HOSTS = OFFICE;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.OFFICE_HOSTS;
    else process.env.OFFICE_HOSTS = before;
  });

  function onHost(host: string, path: string, extra: Record<string, string> = {}): NextRequest {
    return new NextRequest(new URL(path, `https://${host}`), { headers: { host, ...extra } });
  }

  it("shows the parlour's page at / with no session and no trip to /login", () => {
    const response = proxy(onHost("www.example.co.za", "/"));
    assert.equal(redirectedTo(response), null);
    assert.equal(new URL(response.headers.get("x-middleware-rewrite") ?? "").pathname, "/site");
    assert.equal(response.headers.get("x-middleware-request-x-parlour-site"), "1");
  });

  it("sends /login on the parlour's domain to the office's own sign-in", () => {
    const response = proxy(onHost("www.example.co.za", "/login"));
    assert.equal(response.headers.get("location"), `https://${OFFICE}/login`);
  });

  it("does not show an office page on the parlour's domain, even with a session cookie", () => {
    const request = onHost("www.example.co.za", "/book", { cookie: `${SESSION_COOKIE}=not-a-real-session` });
    assert.equal(proxy(request).headers.get("location"), "https://www.example.co.za/");
  });

  it("keeps the office as it was on the office's own address", () => {
    assert.equal(redirectedTo(proxy(onHost(OFFICE, "/"))), "/login");
  });

  it("drops a site mark a visitor sent to the office themselves", () => {
    const response = proxy(onHost(OFFICE, "/login", { "x-parlour-site": "1" }));
    assert.equal(response.headers.get("x-middleware-request-x-parlour-site"), null);
    assert.match(response.headers.get("x-middleware-override-headers") ?? "", /^(?!.*x-parlour-site)/);
  });
});

function withCookies(path: string, cookies: Record<string, string>): NextRequest {
  const headers = new Headers();
  headers.set(
    "cookie",
    Object.entries(cookies)
      .map(([name, value]) => `${name}=${value}`)
      .join("; "),
  );
  return new NextRequest(new URL(path, "http://localhost:3000"), { headers });
}

describe("proxy keeps a member's pages behind the member's own door", () => {
  it("sends a member with no session to the member sign-in, never to the office's", () => {
    for (const path of [
      "/my",
      "/my/certificates/some-id",
      "/my/statements/some-id",
      "/my/payments",
      "/my/plan",
      "/my/plans",
      "/my/more",
      "/my/card",
    ]) {
      assert.equal(redirectedTo(proxy(request(path))), "/my/sign-in", path);
    }
  });

  it("does not let a staff session open a member's pages", () => {
    assert.equal(redirectedTo(proxy(request("/my", "staff-cookie"))), "/my/sign-in");
  });

  it("does not let a phone's enrolment cookie stand in for a session", () => {
    assert.equal(redirectedTo(proxy(withCookies("/my", { [MEMBER_DEVICE_COOKIE]: "x" }))), "/my/sign-in");
  });

  it("lets sign-in, setting up a phone, the member manifest, the offline page and the parlour's logo through with no cookie", () => {
    for (const path of ["/my/sign-in", "/my/enrol", "/my/manifest.webmanifest", "/my/offline", "/my/logo"]) {
      assert.equal(redirectedTo(proxy(request(path))), null, path);
    }
  });

  it("lets a member with a session cookie through to their cover", () => {
    assert.equal(redirectedTo(proxy(withCookies("/my", { [MEMBER_SESSION_COOKIE]: "x" }))), null);
  });

  it("does not let a member's session open an office page", () => {
    assert.equal(redirectedTo(proxy(withCookies("/book", { [MEMBER_SESSION_COOKIE]: "x" }))), "/login");
  });

  it("does not treat a path that merely starts with my as a member page", () => {
    assert.equal(redirectedTo(proxy(request("/mystery"))), "/login");
  });

  it("lets the member's worker through without a cookie", () => {
    // A browser will not register a worker that arrives behind a redirect,
    // and it fetches the script again later with no cookie at all.
    const response = proxy(request("/my/sw.js"));
    assert.equal(response.headers.get("location"), null);
    assert.equal(redirectedTo(response), null);
  });

  it("sends a member with no cookie from their messages to sign in, and asks to come back", () => {
    const fromInbox = proxy(request("/my/inbox")).headers.get("location") ?? "";
    assert.ok(fromInbox.endsWith("/my/sign-in?then=inbox"), fromInbox);
    // Anywhere else goes to the plain sign-in. Only the inbox is returned to.
    const fromPaper = proxy(request("/my/certificates/x")).headers.get("location") ?? "";
    assert.ok(fromPaper.endsWith("/my/sign-in"), fromPaper);
  });

  it("sends a member with no cookie from Payments and the card to sign in, and asks to come back, as the icon's shortcuts need", () => {
    for (const [path, word] of [
      ["/my/payments", "payments"],
      ["/my/card", "card"],
    ]) {
      const location = proxy(request(path)).headers.get("location") ?? "";
      assert.ok(location.endsWith(`/my/sign-in?then=${word}`), location);
    }
    // The other tabs go to the plain sign-in, and so does anything a URL adds.
    for (const path of ["/my", "/my/plan", "/my/more", "/my/card/x"]) {
      const location = proxy(request(path)).headers.get("location") ?? "";
      assert.ok(location.endsWith("/my/sign-in"), `${path}: ${location}`);
    }
  });
});

describe("proxy matcher covers app routes and skips static assets", () => {
  it("runs on / and /login so the cookie check actually fires there", () => {
    assert.equal(matcherHits("http://localhost:3000/"), true);
    assert.equal(matcherHits("http://localhost:3000/login"), true);
  });

  it("does not run on Next internals or favicon, or the cookie check would break assets", () => {
    assert.equal(matcherHits("http://localhost:3000/_next/static/chunk.js"), false);
    assert.equal(matcherHits("http://localhost:3000/_next/image"), false);
    assert.equal(matcherHits("http://localhost:3000/favicon.ico"), false);
    assert.equal(matcherHits("http://localhost:3000/logo.png"), false);
  });
});

describe("the script policy proxy hands every page", () => {
  it("sends a page a policy naming a nonce, and hands the page the same nonce", () => {
    const response = proxy(request("/login"));
    const policy = response.headers.get("content-security-policy") ?? "";
    const nonce = policy.match(/'nonce-([^']+)'/)?.[1];
    assert.ok(nonce, "the policy names a nonce");
    // Next carries request-header overrides on the response under this
    // prefix; it is how the layout's headers() will read the nonce.
    assert.equal(response.headers.get("x-middleware-request-x-nonce"), nonce);
    assert.equal(response.headers.get("x-middleware-request-content-security-policy"), policy);
  });

  it("makes a new nonce for every request", () => {
    const one = proxy(request("/login")).headers.get("content-security-policy");
    const two = proxy(request("/login")).headers.get("content-security-policy");
    assert.notEqual(one, two);
  });

  it("replaces a nonce a visitor sent in, so nobody chooses the nonce their own script will carry", () => {
    const sent = new NextRequest(new URL("/login", "http://localhost:3000"), { headers: { "x-nonce": "chosen-by-them" } });
    const response = proxy(sent);
    assert.notEqual(response.headers.get("x-middleware-request-x-nonce"), "chosen-by-them");
  });

  it("gives a member's own pages the policy too", () => {
    assert.match(proxy(request("/my/sign-in")).headers.get("content-security-policy") ?? "", /'nonce-/);
  });
});
