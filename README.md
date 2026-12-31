# Credit desk

An operator agent that runs Debre Selam Bank's business credit desk for one quarter in Sim Hours (TRP2 Week 4). Each week it reads what the bank knows about ten borrowers, sends the officer on up to two visits, sets every limit, asks for security and files its outlooks. Code checks every limit before it reaches the desk.

The policy it carries out is in [CREDIT_POLICY.md](CREDIT_POLICY.md), how it is built in [DESIGN.md](DESIGN.md), each run in [runs/](runs/) and what the runs taught in [RESULTS.md](RESULTS.md).

## Start it

Node 24 or later and pnpm.

```sh
pnpm install
cp .env.example .env    # then fill in the two keys
pnpm start              # connects out to the Sim Hours relay and waits for runs
```

`.env` holds:

| Variable | What it is |
|---|---|
| `LLM_BASE_URL`, `LLM_API_KEY` | OpenRouter chat endpoint and key |
| `READER_MODEL` | `anthropic/claude-haiku-5.5` |
| `DECIDER_MODEL` | `google/gemini-3.8-flash` |
| `LLM_SPEND_CAP_USD` | hard cap on model spend across all runs (2.8) |
| `SIMHOURS_RELAY_KEY` | the relay key of the endpoint registered under My agents → Endpoints |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` | Langfuse project key pair (service account, Developer) and region, `https://cloud.langfuse.com`. Tracing is off unless all three are set |
| `RUN_KIND` | `practice` (default) or `final`: the tag and environment on every trace |

The endpoint is registered with relay transport on the operator contract, operator@1.0.0, so the agent needs no public address: it connects out to `https://simhours.10academy.org/api/mcp/relay` and answers describe, start_session, deliver, status and stop from there.

Other commands:

| Command | What it does |
|---|---|
| `pnpm test` | guard, statement arithmetic and a whole quarter on a fake desk |
| `pnpm typecheck` | TypeScript check, no build step (Node runs the `.ts` files) |
| `node --env-file=.env scripts/smoke.ts 2` | the real models on the fake desk for two weeks, with cost per week |
| `node --env-file=.env scripts/model-probe.ts` | the model probe behind the choice of models ([evals/model-probe/SUMMARY.md](evals/model-probe/SUMMARY.md)) |
| `node scripts/export-run.ts <run-id> <name> <practice\|final> [link] [score]` | copies one run from `data/runs/` into `runs/<name>/` with its report |

## Models and frameworks

- **Gemini 3.8 Flash** (OpenRouter, reasoning effort low) decides: which borrowers the officer visits, the limits, security and outlooks. It scored 18 of 18 on six hand-built credit cases, against 17 for Sonnet 5.6 at eight times the cost.
- **Claude Haiku 5.5** (OpenRouter) reads: the handbook, closed files and market page, each borrower's file and each officer report, into short notes.
- **Code** does all the arithmetic and every check. In the probe every reader model got statement sums wrong, so receipts, returned items, interest paid by drawing and limit use are worked out in `src/facts.ts`, and funds, the central bank's caps, move size and harsh steps are enforced in `src/guard.ts`.
- TypeScript on Node 24 (type stripping), `node:sqlite` for the run store, `@modelcontextprotocol/sdk` for the desk's tools and the relay, `node:test` for tests. No agent framework.

## Which program answered the runs

`src/main.ts` started `CreditDesk` (`src/desk.ts`) and the relay (`src/operator/relay.ts`). Every run's `session.json` names the version that played it as `<package version>+<commit>`. The parts that took part in each run:

| Part | File | In a run |
|---|---|---|
| Contract handlers | `src/desk.ts`, `src/operator/tools.ts` | start_session, deliver, status, stop |
| Relay transport | `src/operator/relay.ts` | carries every call |
| Desk client | `src/world/desk.ts` | calls the `credit_*` tools, saves every answer under `data/runs/<run>/raw/` |
| Statement arithmetic | `src/facts.ts` | a fact card per borrower each week |
| Reader and decider | `src/agents.ts`, `src/llm.ts` | notes, visits, decisions |
| Guard | `src/guard.ts` | checks and corrects every proposal before a write |
| Store | `src/store.ts` | first answers to repeated events, week claims, the notebook, every write |

## Credit for what is reused

- The relay transport and the operator tool switch come from my Week 3 operator agent, adapted for this desk.
- The first-answer store for repeated events and the spend cap follow my Week 2 and Week 3 harnesses.
- The credit ideas come from the brief's readings: Kiyotaki and Moore 1997 (credit chains), Caballero, Hoshi and Kashyap 2008 (zombie lending), Brier 1950 (scoring outlooks) and NBE SBB/87 (single and group exposure limits).
