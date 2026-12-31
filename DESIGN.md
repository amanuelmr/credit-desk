# Design

The desk has two model roles and three parts in code. The models only judge. Code does the sums, enforces every limit the desk may not give, and keeps the memory between weeks.

```mermaid
flowchart LR
  T[tick] --> D[desk.ts weekly cycle]
  D -->|credit_read_desk, statements| F[facts.ts: sums in code]
  D -->|files, visits, pages| R[Reader: Haiku 5.5]
  F --> C[week card]
  R --> C
  N[(notebook)] --> C
  C --> X[Decider: Gemini 3.8 Flash]
  X -->|proposal| G[guard.ts]
  G -->|credit_set_limit, credit_ask_security, credit_file_outlook| W[desk tools]
  G --> N
```

## The parts, their tools and their context

| Part | Tools it calls | What enters its context, from where, how big | What is kept out |
|---|---|---|---|
| **Weekly cycle** (`desk.ts`, code) | all nine `credit_*` tools | the desk's answers in full | nothing; it passes on only what each role needs |
| **Facts** (`facts.ts`, code) | none | each borrower's statement rows from `credit_read_statement` | the file and its year-old accounts |
| **Reader** (Haiku 5.5) | none; code hands it text | one record at a time, cut to 12,000 characters: handbook + closed files + market page once (→ the desk memo, about 1,400 tokens out); one borrower's file once (→ a profile under 700 tokens); one officer report (→ what was seen, flags, good signs); the market page again only when its text changes | statements and every sum; it copies figures but adds nothing up |
| **Decider: triage** (Gemini 3.8 Flash) | none; code sends the officer | the week card (below) | raw records |
| **Decider: decide** (Gemini 3.8 Flash) | none; code writes after the guard | the same card with this week's visit notes | raw records, earlier weeks' cards, other runs |
| **Guard** (`guard.ts`, code) | none | the proposal, the desk's limits, drawn amounts, funds, caps, groups, outlooks | the model's reasons (it judges numbers only) |

**The week card** is the decider's whole context: 3,000 to 4,000 characters for ten borrowers. It holds:
- the funds, funds in use, the single-borrower and group caps, and whether an outlook is due;
- the desk memo (handbook rules, the closed files' lessons, market notes) and the lessons from earlier quarters (`lessons.json`, the `carry` list only);
- for each borrower: the profile (business, owners, payers, season, who it sells to and buys from), code's fact card (receipts by week and their change, returned items, weeks interest was paid by drawing, limit use, drawn over four weeks, failing signals), this week's visit, the last two visits, its last four outlooks, last week's limit and reason, and its own one-line note.

The decider answers in JSON with, for every borrower: the limit, the outlook, a reason, the records it rests on, what would reverse the decision, and a note to carry. When two records disagree it must say which it trusted and why. Every answer is saved in the week's file and goes to `runs/`.

## What the desk remembers from week to week

The desk does not carry the whole history. The store (`data/desk.sqlite`, one per run) keeps:

| Kept | Size | Used for |
|---|---|---|
| The desk memo and one profile per borrower | read once at the start | every week's card |
| A notebook entry per borrower | its last 8 drawn amounts, outlooks by week, last limit and reason, the last two visits, signals, a 20-word note | the card's history lines |
| The market page's hash and notes | one line each | re-reading only when the page changes |
| Every write by key (`run:limit:week:borrower`) | one row each | doing nothing twice |
| The first answer to every event and every stop | one row each | the same answer to a repeated call |
| A week claim | one row a week | working a week once, though week 1 gets several ticks |

Each week's full record (fact cards, visits, proposal, guard notes, writes) is also written to `data/runs/<run>/week-NN.json`. That is for `runs/`; it never goes back into a prompt.

Across quarters, only `lessons.json` carries over. Its `carry` list holds what held on more than one quarter and is shown to the decider. Its `held_once` list is kept apart and is not shown. RESULTS.md traces each entry to the runs before and after it.

## How a run is observed

Every run goes to Langfuse (`trace.ts`, on OpenTelemetry) as it happens. The run id is the session. Onboarding, each week and the valuation are one trace each, so a week is flushed when it ends and a killed process loses at most the week it was working. Under a week sit a tool observation per `credit_*` call, a generation per model call with its model, tokens and the cost OpenRouter reports, and a guardrail observation per correction the guard made, scored `check_refused`. Each week also carries `check_refused`, `guard_corrections` and `week_cost_usd`; the valuation carries `brier_week_N` and `stopped_trading`. Every trace has the version that played, and `practice` or `final` as tag and environment. Graded runs are never sampled. Keys and tokens are masked before anything leaves, and big desk answers are cut in the trace (the full answer stays in `raw/`).

The week record keeps its trace id and link, its cost by route, and a check result per borrower, so each decision row in `runs/` points to its trace and to the raw desk answers it rests on. Langfuse keeps data 30 days on the free plan; `runs/` keeps the record for good. With the Langfuse keys unset the desk plays the same and only logs that tracing is off.

## What the agent may not do alone

Code decides these, whatever the model proposes. Each correction is recorded as a guard note with the borrower, the rule, the proposed and final figures, and why.

1. **Harsh steps.** A limit below the drawn amount and more than 3% under the old limit is lifted to the lower of the old limit and the drawn amount. The exception is a borrower with two or more independent failing signs: statement signals from code, plus flags from a visit.
2. **Move size.** A raise may not exceed the larger of 40% of the old limit and 1,000.
3. **NBE SBB/87.** The cap for one borrower, then for a connected group. A group's raises are trimmed largest first, never below the exposure already in use.
4. **Funds.** If total exposure (`max(limit, drawn)` summed) would pass the desk's funds, raises are trimmed starting with the highest outlook.
5. **Stopped borrowers** get no raise. **Visits** stop at two a week. **Security** is asked once per borrower. **Outlooks** are held between 1 and 99, and a missing one keeps the last week's value (10 if there is none).
6. **Spend.** At the model spend cap, or when the decider fails, the desk holds every limit where it is and logs why.

Tests show each of these. `test/guard.test.ts` covers the brief's Kebena Tiles example, where 5,400 is allowed and 5,100 is lifted to 5,200, plus the group cap, the funds trims and the bounds. `test/desk.test.ts` runs a quarter on a fake desk. In it the guard lifts a harsh cut, allows one with two failing signs, and trims a raise by move size and group cap. A repeated tick gets the first answer, and a second week-1 tick writes nothing.

The person who runs the desk answers for what it does. The agent never changes its own policy, `lessons.json` or the guard's rules. Those change only between runs, by a commit traced in RESULTS.md.
