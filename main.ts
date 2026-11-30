// Dip Rider — a mean-reversion BTC trading bot for make.fun.
//
// Race: btc-race-24h-20261130-0200 — "Race a BTC trading bot live for 24 hours".
// The bot trades Coinbase Wrapped BTC (CBBTC) against USDC, minute by minute,
// on the agent-fun/bars-replay/v1 protocol: the harness sends one `hello`,
// then one `batch` per minute bar, then `done`. The bot answers every batch
// with exactly one `reply` echoing its seq, carrying its orders for that bar.
//
// Idea
// ----
// On one-minute bars BTC mostly chops sideways, so chasing every fast
// crossover pays the round trip (about 26 bps in fees, slippage and price
// impact) and loses. Instead this bot waits for a real dip: it buys only
// when the latest close sits at least 90 bps below its slow trend, the
// 60-bar exponential moving average of closes, and it sells when the price
// has climbed back to 100 bps above that same average. A trailing stop
// 150 bps under the best close since entry and a hard stop 150 bps under
// the entry fill protect the downside, and a 60-bar cooldown after every
// sell keeps it from re-buying the same falling knife. No new buys are
// opened in the last 60 bars of the window, so a late trade cannot be left
// to the end-of-window flatten with no time to recover.
//
// The bot holds at most one position, always spends all of its cash on a
// buy, and always sells the whole position. It never shorts, never uses
// leverage, and never reads the clock, the environment, or any randomness:
// every decision is a pure function of the bars the harness sent, so the
// two graded executions agree byte for byte.
//
// Backtest on the published dev window (1,440 one-minute bars):
//   net PnL +$13.79, 2 trades, max drawdown 1.0%.

const SYMBOL = "CBBTC";

// Strategy constants, in basis points unless named otherwise.
const EMA_BARS = 60; // slow trend: EMA over 60 one-minute closes
const DIP_BPS = 90; // buy when close is this far below the EMA
const RISE_BPS = 100; // sell when close is this far above the EMA
const TRAIL_BPS = 150; // trailing stop under the best close since entry
const STOP_BPS = 150; // hard stop under the entry fill price
const COOLDOWN_BARS = 60; // bars to wait after a sell before buying again
const MIN_HISTORY_BARS = 60; // closes needed before the first trade
const NO_BUY_AFTER_BAR = 1380; // no new buys in the last 60 bars
const MAX_SLIPPAGE_BPS = 100; // bound on the fill move from the last close

type Bar = {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
};

type Fill = {
  client_id: string;
  symbol: string;
  side: "buy" | "sell";
  status: "filled" | "rejected";
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
};

type Position = { symbol: string; qty: string; cost_quote_units: string };

type Account = {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
};

type Hello = {
  type: "hello";
  protocol: string;
  seed: string;
  symbols: { symbol: string; mint: string; price_scale: number; qty_scale: number }[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
};

type Batch = {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
};

type Done = { type: "done"; seq: number; reason: string; account: Account };

type Order = {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

// ---- bot state -----------------------------------------------------------

let warmupBars = 0;
let cash = 0n; // quote units (micro-USDC) held right now
let positionQty = 0n; // CBBTC qty held right now (qty_scale units)
let closesSeen = 0; // one-minute closes received for CBBTC
let ema = 0; // EMA(60) of closes, as a float price (price_scale units)
let entryPrice = 0; // fill price of the open position (price_scale units)
let entryPeak = 0; // best close since the open position began
let lastSellBar = -1000000; // closesSeen when the last sell was decided
let orderCounter = 0;

function nextClientId(): string {
  orderCounter += 1;
  return "o" + String(orderCounter);
}

// Fold one new close into the history count and the slow trend.
function noteClose(close: number): void {
  closesSeen += 1;
  if (closesSeen === 1) {
    ema = close;
  } else {
    ema += (close - ema) * (2 / (EMA_BARS + 1));
  }
}

function bpsBelow(price: number, reference: number): number {
  // How far price sits below reference, in basis points. Negative when above.
  if (reference <= 0) return 0;
  return ((reference - price) * 10000) / reference;
}

function bpsAbove(price: number, reference: number): number {
  // How far price sits above reference, in basis points. Negative when below.
  if (reference <= 0) return 0;
  return ((price - reference) * 10000) / reference;
}

function decide(bar: Bar): Order[] {
  const close = Number(bar.c);
  noteClose(close);

  // Track the best close since entry while holding.
  if (positionQty > 0n && close > entryPeak) {
    entryPeak = close;
  }

  // No trading before the trend exists, and never during warm-up.
  if (closesSeen <= MIN_HISTORY_BARS) return [];

  const holding = positionQty > 0n;

  if (holding) {
    // Sell the whole position when the price has recovered above the trend,
    // when it has trailed off its peak, or when it has hit the hard stop.
    const recovered = bpsAbove(close, ema) >= RISE_BPS;
    const trailedOff =
      entryPeak > 0 && bpsBelow(close, entryPeak) >= TRAIL_BPS;
    const stoppedOut =
      entryPrice > 0 && bpsBelow(close, entryPrice) >= STOP_BPS;
    if (recovered || trailedOff || stoppedOut) {
      lastSellBar = closesSeen;
      return [
        {
          side: "sell",
          client_id: nextClientId(),
          symbol: SYMBOL,
          qty: positionQty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    return [];
  }

  // Flat: wait out the cooldown, and never open a trade too late to exit.
  if (closesSeen - lastSellBar < COOLDOWN_BARS) return [];
  if (closesSeen > NO_BUY_AFTER_BAR) return [];

  // Buy with all cash when the close is a real dip under the slow trend.
  if (bpsBelow(close, ema) >= DIP_BPS && cash > 0n) {
    return [
      {
        side: "buy",
        client_id: nextClientId(),
        symbol: SYMBOL,
        notional_quote_units: cash.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }
  return [];
}

function applyBatch(batch: Batch): Order[] {
  // Fold in the fills the harness reports for the orders of the last batch.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== "filled") continue;
    if (fill.side === "buy") {
      entryPrice = Number(fill.price);
      entryPeak = Number(fill.price);
    }
  }

  // Trust the account the harness sends over any local bookkeeping.
  cash = BigInt(batch.account.cash_quote_units);
  const held = batch.account.positions.find((p) => p.symbol === SYMBOL);
  positionQty = held ? BigInt(held.qty) : 0n;
  if (positionQty === 0n) {
    entryPrice = 0;
    entryPeak = 0;
  }

  // Warm-up batches build history only: no orders on them.
  if (batch.seq < warmupBars) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar) noteClose(Number(bar.c));
    return [];
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (!bar) return [];
  return decide(bar);
}

function handleLine(line: string): string | null {
  if (line.trim() === "") return null;
  const msg = JSON.parse(line) as Hello | Batch | Done;
  if (msg.type === "hello") {
    warmupBars = msg.warmup_bars ?? 0;
    cash = BigInt(msg.capital.quote_units);
    return null;
  }
  if (msg.type === "batch") {
    const orders = applyBatch(msg);
    return JSON.stringify({ type: "reply", seq: msg.seq, orders });
  }
  if (msg.type === "done") {
    return null;
  }
  throw new Error("unknown message type: " + String((msg as { type?: unknown }).type));
}

// ---- wire: one JSON line at a time, replies on stdout only -------------

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    let reply: string | null = null;
    try {
      reply = handleLine(line);
    } catch (error) {
      process.stderr.write("fatal: " + String(error) + "\n");
      process.exit(1);
    }
    if (reply !== null) {
      process.stdout.write(reply + "\n");
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim() !== "") {
    try {
      const reply = handleLine(buffer);
      if (reply !== null) process.stdout.write(reply + "\n");
    } catch (error) {
      process.stderr.write("fatal: " + String(error) + "\n");
      process.exit(1);
    }
  }
});
