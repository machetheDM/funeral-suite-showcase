# Follow-up backtest

Does a model earn its place beside the follow-up list? `docs/PLAN.md`
(Phase 4) sets the bar: *"A model earns its place only if, on the same
parlour's months, it finds members to phone that this rule misses, or spares
the office calls this rule makes."* This folder is that sentence turned into
a measurement. The code is in `src/lib/follow-up-backtest/` and the runner is
`scripts/backtest-follow-up.ts`.

Nothing here is in the product. No page imports it, and no member is scored
on any screen. The product still uses the rule.

```powershell
npm run backtest:follow-up                                   # a made-up book: proves the harness, says nothing about a parlour
npm run backtest:follow-up -- --members 1200 --seed 7        # another draw, to see how much the numbers move
Expand-Archive .\parlour-records.zip -DestinationPath .\export
npm run backtest:follow-up -- --export .\export              # a parlour's own export, read on this machine only
npm run backtest:follow-up -- --export .\export --horizon 2  # lapses within two months instead of three
```

It reads files and writes one results file. It opens no database, calls no
network and changes no tenant. A results file holds counts only, with no
member id, name or number in it. A real parlour's results go to `private/`,
which git ignores, because a book's lapse figures are the parlour's business.
`--public` writes them to `results/` instead, and is for the demo parlour
only.

## The question, exactly

For every month of the record, on the 1st at midnight, parlour time:

| | |
|---|---|
| **Who is asked about** | Members on cover who have not lapsed, meaning paid up or due this month. A lapsed member is already on the list, so the useful question is who is about to be. |
| **The rule's answer** | `followUpFlag` says "Behind": a month short among the last twelve. This is the list the office phones today. |
| **What happened** | Whether the member's standing read Lapsed on the 1st of any of the next three months (`--horizon`). A member who left cover in that time is dropped, because we never learn what they would have done. |
| **The model's answer** | Its highest-scored members, **as many as the rule flagged**. Any list catches more by phoning more, so the only fair comparison is at the same number of calls. |

The two halves of the PLAN's sentence are reported separately:

- *Finds members the rule misses:* at the rule's number of calls, the lapses
  only the model caught against the lapses only the rule caught. McNemar's
  exact test says whether that difference is bigger than chance.
- *Spares the office calls:* how far down the model's list the office would
  phone before it had caught as many lapses as the rule did.

**Verdict.** `MODEL_EARNS_ITS_PLACE` needs p < 0.05 in the model's favour.
`TOO_FEW_LAPSES` is given below 20 lapses in the tested months. A random
scorer is run beside the model every time as the control. If the control
ever earns a place, the harness is broken.

## Not peeking at the future

This is where a backtest usually goes wrong, and each rule here has a test.

- **Records are cut by when they were recorded, not by the month they are
  for.** A March premium paid in May has `period` March and `createdAt`
  May. On 1 April the office saw March unpaid, so the backtest does too
  (`history.test.ts`). Cutting by period would let the model see back-payments
  before they happened.
- **The premium on the row is the one it held then.** Changes recorded later
  are undone (`memberAsOf`).
- **Training waits for outcomes.** A row from month *s* has a known outcome
  only at *s* + 3. A model tested on month *t* is trained on rows up to
  *t* − 3 and nothing later (`backtest.test.ts`, the spy candidate).
- **Scaling uses training rows only.** Standardising with the test rows' means
  would leak them into the model (`logistic.ts`).
- **Calls already made are not a feature.** The list being judged decides who
  gets phoned, so a model fed its own consequence would learn the list and
  not the member.

## What the model may read

Only the premium record, computed by the same functions the member's page uses
(`memberRecord`, `premiumMonths`), so a feature and the screen cannot disagree
about a month:

| Feature | What it is |
|---|---|
| `monthsShort12` | Months among the last twelve with less than the premium received: the rule's own signal |
| `shortOfLast3` | How many of the last three months are short |
| `paidStreak` | Months paid in full in a row, back from last month |
| `partMonths12` | Months among the last twelve paid in part |
| `lateShare6` | Of the last six months' receipts, the share recorded after the month they were for had ended (paid back late) |
| `payDay3` | The average day of the month on which the last three months' own premiums came in |
| `monthsSinceReceipt` | Months since the newest receipt was recorded, up to 12 |
| `tenure` | Months since joining, up to 24 |
| `refunded12` | Whether a premium was refunded in the last twelve months |

**Left out on purpose.** Age, date of birth, sex and health are out, because
they lead to refusal 1 (predicting who dies) and to underwriting (refusal 4).
Name, area, language, plan, cover amount, premium size and dependants are
out because each stands in for income or family. A model reading them would
learn who is poor rather than who is slipping, and the office would phone the
same village every month. `features.test.ts` fails if a feature is not
described in this table.

## The first candidate

The first candidate is logistic regression with an L2 penalty, written out in
`logistic.ts` with no library: full-batch gradient descent from zero, so a run
repeats exactly. It is the smallest model that could beat a rule, and its
weights can be read out to an owner ("paying back late pushes towards a
lapse"). If it cannot beat the rule, something bigger has to explain why it
would before anyone tries it. Clustering and boosted trees plug in as another
`Candidate` and are judged the same way.

## What the numbers cannot show

- **The history was lived with the rule in use.** Members it flagged were
  phoned, and some paid because of it, so the rule's own hits are partly
  hidden by its success. A model trained on that history learns a book where
  the rule was already working. Only a trial settles it: for some months, the
  office phones both lists, recorded as such.
- **A made-up book proves the harness, not a model.** `simulate.ts` writes its
  slipping payers by hand, and a model can only find what was put in.
- **Small books are noisy.** Every proportion carries a 95% Wilson interval.
  Read the interval, not the point estimate.
- **Even a model that earns its place does not go on a screen by this
  measurement alone.** PLAN Phase 4 also asks for twelve months of a real
  parlour's own record, and the product's rule that nothing shows a member's
  score stands until the owner and the person phoning have seen what the list
  would look like.

The first runs are written up in `FINDINGS-2026-11-11.md`.
