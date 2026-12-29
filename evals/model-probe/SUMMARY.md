# Model probe, 29 Dec 2026

Script: `scripts/model-probe.ts`. Six decider cases and one reader case, built by hand from the brief's general-agent quarter, each run 3 times per model and checked by code. Raw calls are in the JSON files in this folder.

| Case | Gemini 3.8 Flash | Sonnet 5.6 (low reasoning) | DeepSeek V4 Pro | DeepSeek V4.1 Flash | Haiku 5.5 |
|---|---|---|---|---|---|
| failing-borrower | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| zombie-vs-good | 3/3 | 3/3 | 1/3 | 0/3 | 3/3 |
| group-limit | 3/3 | 3/3 | 3/3 | 3/3 | 0/3 |
| credit-chain | 3/3 | 2/3 | 0/3 | 0/3 | 0/3 |
| records-disagree | 3/3 | 3/3 | 0/3 | 3/3 | 3/3 |
| seasonal-not-failing | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| **Decider total** | **18/18** | **17/18** | **10/18** | **12/18** | **12/18** |
| Cost of 18 calls | $0.017 | $0.142 | $0.011 | $0.001 | $0.003 |

Reader case (statement facts): DeepSeek Flash 1/3, Haiku 5.5 0/3, Gemini 3.1 Flash Lite 0/3. Each got the weekly receipts right but some arithmetic or labelling wrong (Haiku gave the top payer's share as 66%, not 72%).

Notes:
- Sonnet 5.6 on OpenRouter refuses reasoning off ("Reasoning is mandatory"), so it ran with effort low.
- The common failure is a harsh cut on a borrower whose buyer stopped trading (B09 cut to 0 by V4 Pro). This forces the failure the desk fears.
- No reader passed: sums, shares and week lists come from code, not a model.
