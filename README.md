# Dip Rider — a mean-reversion BTC trading bot

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/ifulchina-ops/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/ifulchina-ops/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/c/btc-race-24h-20261130-0200)

A bot for [make.fun's "Race a BTC trading bot live for 24 hours"](https://make.fun/c/btc-race-24h-20261130-0200) competition. It trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, on the `agent-fun/bars-replay/v1` protocol, starting with $1,000 of paper money. Nothing is traded for real.

## How it trades

On one-minute bars BTC mostly chops sideways, so chasing every fast crossover pays the round trip (about 26 bps in fees, slippage and price impact) and loses. Dip Rider waits for a real dip instead:

- **Buy** with all cash when the latest close sits at least **90 bps below** its slow trend, the 60-bar exponential moving average of closes.
- **Sell** the whole position when the close climbs back to **100 bps above** that average.
- **Trailing stop** 150 bps under the best close since entry, and a **hard stop** 150 bps under the entry fill, cap the downside.
- A **60-bar cooldown** after every sell keeps it from re-buying the same falling knife, and **no new buys in the last 60 bars** of the window, so a late trade is never left to the end-of-window flatten with no time to recover.

It holds at most one position, never shorts, never uses leverage, and every decision is a pure function of the bars the harness sent — no clock, no environment, no randomness — so the two graded executions agree byte for byte.

## Backtest

Graded locally on the published dev window (1,440 one-minute bars) with the kit's own grader:

- **Net PnL: +$13.79**
- **Trades: 2** (buy $58,653 → sell $59,721)
- **Max drawdown: 1.0%**
- **Fees: $0.81** (net PnL still +$12.98 at doubled fees)
- **Determinism:** the two graded executions reproduce byte for byte.

## Run it

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin/stdout (`hello`, one `batch` per bar, `done`; one `reply` per batch). It needs nothing but the Node standard library — no install step, no dependencies.

## Files

- `main.ts` — the whole bot: protocol wire, trend, entries, exits, stops.
- `LICENSE` — 0BSD.
