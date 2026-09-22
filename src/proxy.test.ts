/**
 * Optimistic cookie check in proxy.ts.
 *
 * These call the function with a NextRequest. They do not start a Next
 * server, so they do not prove the `matcher` config, and they do not prove
 * the login form. A present cookie is still not a valid session — that is
 * requireActor, tested in auth.test.ts.
 *
 *   npx tsx --test src/proxy.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { proxy } from "./proxy";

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
