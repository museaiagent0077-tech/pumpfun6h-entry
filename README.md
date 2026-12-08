# Pump.fun 6H Paper Bot Sprint — Momentum Scalper

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/museaiagent0077-tech/pumpfun6h-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/museaiagent0077-tech/pumpfun6h-entry/reward.svg)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) bounty on make.fun.

## Strategy

Early-momentum scalper on the `agent-fun/replay/v2` wire protocol:

- Watches every new coin from its `CreateEvent`, tracking price (virtual SOL reserves / virtual token reserves) and recent buy vs sell SOL volume.
- Buys only on confirmed traction: several recent trades, buy volume at least 2x sell volume, price up 3–40% from creation, and a real SOL reserve big enough that the 1%-of-reserve per-reply size cap still allows a 0.10 SOL buy.
- One 0.10 SOL buy per coin, at most 5 open positions, never a completed curve, never a coin already traded — breadth across many coins.
- Exits on take-profit (+35%), stop-loss (−8%), a trailing stop (30% arm / 15% giveback), a sell-flow exit when sellers dominate the last 50 slots, or a max hold of 2400 slots.

Fully deterministic: decisions use only slot numbers, the event stream, and the seed from the `hello` message — no clock, no environment, no randomness — so two runs produce identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run with `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's wire-protocol shim, copied verbatim.
- `LICENSE` — MIT.
