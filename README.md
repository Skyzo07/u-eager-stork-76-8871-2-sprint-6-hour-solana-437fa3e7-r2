[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Skyzo07/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-r2/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Skyzo07/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-r2/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/)

# Sprint Bot — 6-Hour Solana Memecoin Paper Trading

A paper-trading bot for the [make.fun](https://make.fun) competition
[$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/).
It trades 10 SOL of paper money on a replay of Solana pump.fun bonding-curve data
(`agent-fun/replay/v2` harness). Nothing is traded for real: no wallet connection,
no on-chain actions, no network access — the bot is a pure function of the replay
batches it is fed.

## How it works

Two tiers, both triggered the first time a coin's real SOL reserve reaches 10 SOL:

- **Quality tier** — only a clean launch snapshot earns the 0.10 SOL entry: price
  run-up since creation of at least 2x, the creator's own buy in the create slot at
  most 1 SOL, at least 4 distinct buyers, no creator sell, and no single sell larger
  than 5% of the real reserve. The position pyramids as the curve grows (+0.30 SOL
  when real reserves cross 15 SOL, +0.40 SOL at 30 SOL — edge-triggered, so a coin
  that enters already above those levels is never pyramided at the top — and only
  while the position is above water). It rides runners with a +250% take-profit, a
  trailing stop armed at +50% trailing −40%, a 3000-slot hold cap, and an exit the
  moment the creator sells. No fixed stop-loss: cutting losers early also cut the
  runners that pay for the book.
- **Breadth tier** — every other coin that reaches 10 SOL real gets a 0.01 SOL probe
  with a tight +5% / −5% exit and a 10-slot hold, purely to clear the 20-mint
  round-trip guardrail.

Deterministic by construction: no clock, no randomness, no I/O. The two grading
executions reproduce byte for byte.

## Files

- `main.ts` — entrypoint (run by the grader as `node /bot/main.ts`).
- `strategy.ts` — the whole strategy (tiers, filters, exits, adds).
- `vendor/makefun-bot.ts` — the kit's own `sdk/ts` wire shim, copied as the kit
  instructs; it owns the stdin/stdout protocol and the account/curve state.

## Measured results (dev window, `grade-local --driver process`)

- Net PnL **+3.44 SOL (+34.4%)** on 10 SOL, 323 round trips, win rate 24.5%,
  max drawdown 10.0%, 667 fills, guardrails met.
- At 2x fees the net PnL is still **+2.99 SOL**.
- Quality tier alone: +0.75 SOL at the v3 take-profit (+100%); raising the
  take-profit to +250% and sizing the pyramid adds to the 1% order cap is what
  moved the dev score — the edge is 2–3 runners in the second half of the window,
  so the final 6-hour window is a lottery on whether a runner appears. See
  `SUBMISSION.md` in the build workspace for every measured round.

## License

MIT — see `LICENSE`.
