# 0006. The model reads and drafts; a named person decides

- Status: Accepted
- Decided: limits written September 2026, before any model call; built
  10 and 28 October 2026; the follow-up backtest 11 November 2026

## Context

Funeral cover is regulated, and a family reads every word the parlour
sends. A language model is useful for reading a photographed notice of
death or a WhatsApp message at 2am, and for a first draft of a tribute. It
is not acceptable for it to approve a claim, record a premium, or send a
message by itself.

## Decision

- The limit of each AI feature was written down before it was built
  ([`ARCHITECTURE.md` §5](../ARCHITECTURE.md)), so it is not negotiated
  afterwards.
- **Assistants** (office and member) have read-only tools that go through
  the same `withActor` / `withMember` layer as a page: RLS, role checks and
  the audit trail apply. They cannot write.
- **Readers** (notice of death, waiting message) fill a draft. A person
  confirms every field before a case opens. A field the model is unsure of
  is left blank, not guessed.
- **Tribute drafts** are held until a person approves the wording.
- Daily caps per parlour and per member are counted from the audit trail;
  a monthly spend limit is set on the API workspace.
- With no API key, or the provider down, the AI screens say so and nothing
  else changes.

## Alternatives considered

- **Retrieval over a vector index.** The facts are in a relational database
  already scoped by RLS; tools that query it keep one access path and one
  audit trail.
- **Automatic claim decisions.** Refused (refusal 2), not deferred.

## Consequences

- Accuracy is measured, not assumed: `evals/readings/` holds made-up cases in
  four languages and a scorer that counts *misread* (wrong plus invented)
  separately from *blank*. Misread should be nought before a reader is
  relied on.
- Real notices are kept out of the repository and never sent to a
  free-tier provider that may keep what it is sent.
- A run reports a 95% Wilson interval on the misread rate, and
  `--report` pools runs, because one clean run of fifteen fields proves
  little: about 73 offered fields must all be right to claim fewer than
  one misread in 20, and about 381 for one in 100.
- The same rule holds for a predictive model. The office's follow-up list
  is a plain rule. A lapse model may replace or join it only if, on the
  same parlour's months and at the same number of calls, it finds members
  the rule misses or spares calls the rule makes. `evals/follow-up/` is
  that bar as a measurement: offline, read from an owner's export, with
  leakage guards, a random-score control, McNemar's exact test and a
  power analysis. Nothing in the product imports it or scores a member.

## How we know it holds

- `src/lib/assistant/*.test.ts` (tool loop, member guard, readers, drafts).
- `npm run eval:readings` and the findings of
  [1 November](../../evals/readings/FINDINGS-2026-11-01.md) and
  [11 November](../../evals/readings/FINDINGS-2026-11-11.md), which state
  plainly that those runs used free Gemini models, not Claude.
- `npm run backtest:follow-up` and its
  [findings](../../evals/follow-up/FINDINGS-2026-11-11.md): the rule holds
  on the demo book, where there is nothing to find; a signal planted in a
  made-up book is found (272 lapses caught against the rule's 178), which
  proves the harness and not a model; and a book of 200 members detects
  that planted signal in only 4 of 10 draws, 800 in 10 of 10.
- `backtest.test.ts` fails if any page, route or library outside the
  backtest imports it.

Long form: [`ARCHITECTURE.md` §5](../ARCHITECTURE.md),
[`THREAT-MODEL.md`, "The language layer"](../THREAT-MODEL.md).
