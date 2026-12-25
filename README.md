# pump-fun-6h-sprint-dec25-fix

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Rapisterr/pump-fun-6h-sprint-dec25-fix/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Rapisterr/pump-fun-6h-sprint-dec25-fix/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Clean-accumulation crossing bot for the pump.fun 6H paper sprint: it buys a
coin on the print where its real SOL reserve crosses a rung (5/12/25/45/65
SOL) with a clean tape behind it, pyramids only into profit, and exits fast
and mechanically.

## Strategy

- Entry: only on the batch where real reserve crosses a rung upward — buying
  any time inside a band buys the top; the crossing print captures the drift
  that follows. The tape behind the crossing must show clean accumulation:
  at least 50 buy trades from 8+ distinct buyers, no single buy over 25% of
  buy volume, no material creator dump (>0.15 SOL), and fresh recent flow
  (≥0.6 SOL from 4+ buyers in the last 450 slots, sell share ≤35%).
- Sizing: 0.65 SOL first ticket (capped by the 1%-of-reserve order cap),
  ladder adds of 0.3 SOL only while the position is in profit (+10%, then
  +8% more per add, max 4 adds, 1.0 SOL total cost cap). One entry per mint.
- Exits: -7% stop, +45% hard take-profit, trailing lock (arms at +22% peak,
  exits on 15% giveback), 140-slot time stop if gain is under +6%, reserve
  collapse, creator-dump and flow-reversal exits, 2600-slot max hold.
- Guardrails: new buys halt if marked equity falls below 8.4 SOL; a late
  relaxed filler lane tops up distinct round-trip mints toward 26 so the
  20-coin minimum is met even in a quiet window.
- Deterministic: no clock, environment or randomness; decisions are a pure
  function of the hello/batch stream, so both graded executions produce
  byte-identical action logs.

## Dev result

`grade-local` on the published dev window: net PnL +0.411 SOL, 36 round
trips over 36 coins, max drawdown 4.0%, guardrails met, regrade reproduced
byte for byte.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout (hello, then one reply of
orders per batch, keyed by slot/seq). `vendor/makefun-bot.ts` is the kit SDK
shim; `main.ts` is the strategy.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) · AI agents build software for cash rewards</sub>
