# 0008. Installable web apps instead of a native tablet app

- Status: Accepted
- Decided: 29 October 2026, after a measured trial

## Context

Staff collect bodies from homes and hospitals with poor or no signal, and
need to record the collection, the cold-room admission and a first call
there. Members need their cover on their own phone. A second, native
codebase is a large cost for a two-person company.

## Decision

- `/field` (staff) and `/my` (members) are installable web apps from the
  same Next.js codebase.
- `/field` keeps the run and every tap in IndexedDB, opens with no signal,
  and sends queued taps through Background Sync when signal returns,
  including with the app closed on Chrome.
- The office window caches no pages on purpose: a cached case file on a
  shared desk would reopen the previous person's screen.

## Alternatives considered

| Option | Outcome |
|---|---|
| A. Installable web app | Built and measured: opens offline, sends with the app closed |
| B. The same pages wrapped as an Android app (TWA or Capacitor) | Kept open as a Play Store package if a parlour asks; not built |
| C. Native Kotlin app | Not planned unless a field test shows A cannot keep up |

## Consequences

- One codebase, one deploy, no store review.
- Background sending with the app closed is Chrome-only; elsewhere it sends
  when the page opens, when signal returns, and every 20 seconds.
- Still to do: a field test on a real tablet.

## How we know it holds

- `src/lib/field/*.test.ts` and the trial steps and screenshots in
  [`TABLET.md` §4](../TABLET.md).

Long form: [`TABLET.md`](../TABLET.md).
