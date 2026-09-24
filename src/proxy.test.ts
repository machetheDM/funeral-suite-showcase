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
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
// Next 16 renamed the file convention to proxy.ts; the testing export is
// still named Middleware. Without this assertion the matcher is untested
// config that can exclude /login (or include favicon) without anyone noticing.
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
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

  it("redirects a request with a session cookie away from /login", () => {
    // Garbage on purpose: proxy must not validate the token. A CDN cannot.
    const response = proxy(request("/login", "not-a-real-session"));
    assert.equal(response.status, 307);
    assert.equal(redirectedTo(response), "/");
  });

  it("lets a request with a session cookie through to somewhere other than /login", () => {
    const response = proxy(request("/", "not-a-real-session"));
    assert.equal(redirectedTo(response), null);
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
