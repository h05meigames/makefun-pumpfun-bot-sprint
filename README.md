[![Bounty](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/h05meigames/makefun-pumpfun-bot-sprint/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/h05meigames/makefun-pumpfun-bot-sprint/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

# Pump.fun Bot Sprint — slow-build scalper

Entry for [Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) — a Solana trading bot that trades paper money on a replay of pump.fun bonding-curve data, ranked on net PnL.

Referral: https://make.fun/r/0ene8b3q

## Strategy

One small buy per coin (0.012 SOL at real reserves ≥ 1 SOL, clearing the 0.01 SOL round-trip floor), only on young coins whose price has risen 0–25% since creation, that needed at least 2 trades to reach 1 SOL of real reserves, with net buy flow from at least 2 wallets and a creator who has not sold. Then:

- **Bank early:** sell 70% at +5%.
- **Runner:** the remaining 30% rides to +60% take-profit, or exits on a 15% giveback from its post-partial peak / after 500 slots.
- **Cut losers:** stop-loss −30%, and a 1500-slot time stop (a slot is too valuable to hold a dead coin).
- **Never jam a slot:** a sell refused for size is retried in halves and then left for completion/flatten, so a drained curve cannot flood the log or trap a position.

Everything is exact bigint arithmetic — no clock, no randomness, no environment reads — so the grader's two runs agree byte for byte.

## Why this shape

Measured on the kit's dev window (1222 mints, 27 Nov 2026): a coin's price typically spikes ~+40% soon after creation and then bleeds back to ~its create price, so holding loses and the money is in the first small rise. Buying at real reserves ≥ 2 SOL buys the top (median entry rise +28%, median peak after entry ~0%); buying at ≥ 1 SOL with a ≤ +25% rise cap selects the slower builds. The 0.012 SOL stake is the smallest size that clears the round-trip floor after the 1%-of-real-reserves cap and the fixed per-order fees.

## Local grade (dev window, `grade-local --driver process`)

- Net PnL **−0.0643 SOL** (local sim mean −0.0623 SOL over 4 failed-tx keys)
- 113 round trips, 113 distinct mints, 25.7% win rate, max drawdown 0.8%
- Guardrails: compliant (≥ 20 counted mints, drawdown ≤ 50%)
- Determinism: two runs reproduce byte for byte (`l1 reproduced: true`)

## Files

- `main.ts` — entrypoint (`node main.ts`, runs on Node 22 via the kit SDK)
- `strategy.ts` — the whole strategy (single file, parameterized, documented)
- `vendor/makefun-bot.ts` — the kit SDK shim, byte-identical to `sdk/ts/makefun-bot.ts`

## License

MIT
