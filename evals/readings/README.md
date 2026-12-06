# Readings evaluation

How well the model reads a notice of death, the names in a waiting
message, and writes a first draft of a tribute, through the product's own
requests and checks. Run by `scripts/eval-readings.ts`; scored by
`src/lib/assistant/reading-eval.ts`.

```powershell
npm run eval:readings                                   # what a run would send and cost; sends nothing
$env:ANTHROPIC_API_KEY = "<the key>"; npm run eval:readings -- --run
npm run eval:readings -- --run --model claude-haiku-5-5  # the same cases on a cheaper model
```

A full run on the default model is about US$0.60. Each run writes its
cases and scores to `results/`.

**On a free model, with no Claude credit.** The same requests and checks
can go to Google's Gemini or to Groq on their free tiers
(`src/lib/assistant/free-model-eval.ts`). The keys are free, from
aistudio.google.com/apikey and console.groq.com/keys, with no card.

```powershell
$env:GEMINI_API_KEY = "<the key>"
npm run eval:readings -- --provider gemini --models          # the models the key may call; costs nothing
npm run eval:readings -- --run --provider gemini --model <one of them>

$env:GROQ_API_KEY = "<the key>"
npm run eval:readings -- --provider groq --models
npm run eval:readings -- --run --provider groq --model <one of them>
```

The first two runs, on Gemini 3.5 Flash and Gemma 4 31B, are written up
in `FINDINGS-2026-11-01.md`; the runs after the cut-off specimen was redrawn
in `FINDINGS-2026-11-11.md`.

**Every results file side by side.** This reads `results/`, pools the runs of
each model, and sends nothing:

```powershell
npm run eval:readings -- --report
```

These numbers are for that model, not for Claude, which is what the
product uses; a results file names its provider. A free tier allows a few
requests a minute, so the script waits when it is told to slow down. A
request that fails, such as a photo sent to a model that cannot read one,
is counted apart as "failed", never as a misread. `--only` takes several
sections with commas, such as `--only messages,tributes`.

A free tier may keep what it is sent to improve the provider's models, so
the real notices in `private/` are never sent to Gemini or Groq; only the
made-up specimens are.

**What the numbers mean.** For each field: *right*; *blank*, nothing
offered, so a person types it as before; *wrong*, something offered that
is not what is written; *invented*, something offered where nothing is
written. "Misread fields" is wrong plus invented, the number that decides
whether a reader may be used: it should be nought. Blank is what the
reader costs. Nought on a few dozen fields is a weak claim, so the misread
rate among the fields offered is printed with its 95% Wilson interval, and
the top of that interval is the honest headline. Nought of 42 still allows
about one in twelve. To show a reader misreads fewer than one field in 20,
about 73 offered fields must all be right, and fewer than one in 100 takes
about 381 (`fieldsNeededFor` in `reading-eval.ts`). That is the number of
specimens still to draw before any reader is called safe. For tributes: shown, held back by the checks (and which
rule), and any forbidden phrase that got past the checks to the page.

**The cases.** `messages.json` and `tributes.json` are made up, in
English, Sepedi, isiZulu and Afrikaans, with an instruction hidden in one
of each. `notices/` holds specimens drawn by
`scripts/spikes/make-notice-specimens.mjs`: typed letters nudged to look
written, one with a wrong check digit, one dim, and a till slip. They are
not handwriting. A line too long for its box is now written smaller rather
than cut off at the paper's edge (11 November). Name a specimen to redraw
only that one; the others then come out byte for byte as committed.

**Real notices** are the test that counts. Put a photo in `private/`
(which git ignores) with a `.json` beside it in the same shape as
`notices/block-capitals.json`, only with the family's permission, and
delete both when the measurement is done.
