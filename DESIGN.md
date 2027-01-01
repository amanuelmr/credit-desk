# Design

Two model roles and three parts in code. The models only judge. Code does the sums, enforces every limit the desk may not give, and keeps the memory between weeks.

```mermaid
flowchart LR
  T[tick] --> D[desk.ts weekly cycle]
  D -->|statements| F[facts.ts: sums in code]
  D -->|files, visits, pages| R[Reader: Haiku 5.5]
  F --> C[week card]
  R --> C
  N[(notebook)] --> C
  C --> X[Decider: Gemini 3.8 Flash]
  X -->|proposal| G[guard.ts]
  G -->|set_limit, ask_security, file_outlook| W[desk tools]
  G --> N
```

## The parts, their tools and their context

| Part | Tools | What enters its context, from where, how big | Kept out |
|---|---|---|---|
| **Weekly cycle** (`desk.ts`, code) | all nine `credit_*` tools | the desk's answers in full | nothing; it passes each role only what it needs |
| **Facts** (`facts.ts`, code) | none | one borrower's statement rows | the file and its year-old accounts |
| **Reader** (Haiku 5.5) | none; code hands it text | one record at a time, cut to 12,000 characters: handbook, closed files and market page once (→ desk memo, ~1,400 tokens); each file once (→ profile, <700 tokens); each officer report (→ seen, flags, good signs); the market page again only when it changes | statements and every sum: it copies figures, adds nothing up |
| **Decider: triage** (Gemini 3.8 Flash) | none; code sends the officer | the week card | raw records |
| **Decider: decide** (Gemini 3.8 Flash) | none; code writes after the guard | the week card with this week's visits | raw records, earlier cards, other runs |
| **Guard** (`guard.ts`, code) | none | the proposal, limits, drawn, funds, caps, groups, outlooks | the model's reasons: it checks numbers only |

**The week card** (3,000 to 4,000 characters) is the decider's whole context: funds, caps, whether an outlook is due, the memo and `carry` lessons; per borrower its profile, code's fact card (receipts by week, returned items, interest paid by drawing, limit use, failing signals), recent visits, last four outlooks, last week's limit and reason, and its own note.

Per borrower the decider returns limit, outlook, reason, the records it rests on, what would reverse it and a note; when records disagree it says which it trusted and why.

## What the desk remembers from week to week

Not the whole history. The store (`data/desk.sqlite`, one per run) keeps:

| Kept | Size | Used for |
|---|---|---|
| The memo and one profile per borrower | read once | every week's card |
| A notebook entry per borrower | last 8 drawn amounts, outlooks by week, last limit and reason, last two visits, signals, a 20-word note | the card's history lines |
| The market page's hash and notes | one line each | re-reading only on change |
| Every write by key (`run:limit:week:borrower`) | one row each | doing nothing twice |
| The first answer to every event and stop | one row each | the same answer to a repeat |
| A week claim | one row a week | working a week once, though week 1 gets several ticks |

Each week's full record (facts, visits, proposal, guard notes, writes, cost, trace link) goes to `week-NN.json` for `runs/`, never back into a prompt; each week is also a Langfuse trace (`trace.ts`). Across quarters only `lessons.json` carries: `carry` (held on more than one quarter) reaches the decider, `held_once` is kept apart.

## What the agent may not do alone

Code decides these whatever the model proposes, recording each correction with its rule, figures and reason.

1. **Harsh steps.** A limit below the drawn amount and more than 3% under the old limit is lifted to the lower of the two, unless the borrower has two or more independent failing signs (statement signals from code plus visit flags).
2. **Move size.** A raise may not exceed twice the old limit. This only stops a runaway figure: the handbook has no rule on the size of a raise, and an earlier 40% cap kept whole coffee lots from fitting. Who gets funds is decided in `src/allocate.ts`.
3. **NBE SBB/87.** The cap for one borrower, then for a connected group; a group's raises are trimmed largest first, never below exposure in use. Groups are joined in code: the desk's group field, either borrower naming the other, or a shared full owner name. If a cap is unknown, no raise may lift a borrower's or group's exposure above where it stands.
4. **Funds.** If total exposure (`max(limit, drawn)` summed) would pass the funds, raises are trimmed, highest outlook first.
5. **Stopped borrowers** get no raise; **visits** stop at two a week; **security** is asked once; **outlooks** stay between 1 and 99, a missing one keeps last week's.
6. **Spend.** At the spend cap, or when the decider fails, every limit is held and the reason logged.

`test/guard.test.ts` and `test/desk.test.ts` show each rule correcting a move, and a repeated tick worked once. The person who runs the desk answers for it; the agent never changes its policy, `lessons.json` or the guard, which change only between runs by a commit traced in RESULTS.md.
