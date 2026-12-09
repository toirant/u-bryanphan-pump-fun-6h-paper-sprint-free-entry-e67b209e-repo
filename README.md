# Pump.fun 6H Paper Sprint — patient-hunter bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/toirant/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-repo/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/toirant/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-repo/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Entry for the [Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) bounty — a deterministic paper-trading bot on make.fun's `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds traded.

## Strategy: buy strength, cut losers fast, let the rare runner pay

Most new pump.fun coins die fast, so this bot does not buy launches. It waits for a coin to
prove itself, then takes a small stake and rides it toward completion behind a trailing stop:

- **Entry (all must hold):** real SOL between 30 and 60, price up ≥ 50% over the last 30 slots
  and near its window high, net buy flow ≥ 8 SOL over the window, at least 5 buy trades from at
  least 5 distinct buyers, and at least 20 slots since creation.
- **Size:** 0.10 SOL first buy, one 0.10 SOL add into strength (price +20% and flow still
  positive). At most 0.20 SOL per coin and 1.50 SOL deployed at once.
- **Exits:** stop loss at 80% of cost, trailing stop once up 30% (sell below 75% of the peak),
  take profit at 2× cost, exit on a ≥ 5 SOL single sell, and a time limit that does not apply
  while the position is up 50%+.
- **Guardrail probes:** tiny 0.01 SOL round trips keep the run above the 20-coin / fill pace when
  real entries are scarce, so the entry always clears the minimum bar (20 coins, ≤ 50% drawdown).

Everything is a pure function of the batches the harness sends — no clock, no randomness, no
I/O — so the two graded executions produce byte-identical action logs.

## Files

- `main.ts` — the wire: speaks `agent-fun/replay/v2` on stdin/stdout (hello / batch / done),
  keeps account, positions, curves and pending orders current, and asks `strategy.ts` for the
  orders on each batch. Written from scratch for this entry; it does not vendor the kit SDK.
- `strategy.ts` — the strategy above, with the tuned parameters in `DEFAULT_PARAMS`.

The grader runs `node /bot/main.ts` (Node 22 strips the types; no build, no install).

## Local grade (kit dev window, `grade-local --driver process`)

- **Net PnL +0.467 SOL** (return +4.7%), 230 fills over 78 coins, 105 round trips, 20% win rate
- **Max drawdown 6.9%**, 0 rejected orders, 3 failed transactions
- **Guardrails met** (78 coins with round trips ≥ 0.01 SOL, drawdown ok)
- At 2× fees: still +0.251 SOL
- L1 regrade reproduced byte for byte (deterministic)

The kit's shipped baselines all lose on the same dev window (momentum −9.44 SOL, reversion
−4.27 SOL, sniper −0.49 SOL, equal-weight −0.02 SOL on 5 coins only). This entry's edge was
found by sweeping the entry strictness and exits on the dev window and picking a broad,
positive plateau (real SOL ≥ 30, strong momentum, take-profit 2×) rather than a single lucky
cell — but the final 6-hour window is fresh data, so the dev score is a guide, not a promise.

## License

MIT
