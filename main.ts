// Mean-reversion dip-buying scalper for agent-fun/bars-replay/v1 (BTC 24h race).
//
// Strategy (all amounts in micro-USDC, all prices in the symbol's price_scale
// ints, all math in BigInt so it is exact and deterministic):
//   - Every minute, look at the 15-minute close-to-close return.
//   - Flat and the 15m return is <= -25 bps: buy one $100 hand of CBBTC.
//   - Holding and the dip persists: add another $100 hand on each further dip
//     bar, while the position's value at the latest close stays <= $999.
//   - Holding and any exit fires, sell the whole position:
//       * 15m return >= +100 bps (the dip reverted), or
//       * position PnL vs average cost >= +120 bps (take profit), or
//       * position PnL vs average cost <= -150 bps (stop loss).
//   - One bar of execution lag: an order decided on bar k fills at bar k+1's
//     open, so the signal is always one bar stale by construction; the
//     thresholds above were tuned with that lag in the loop (offline sim
//     reproduced the engine's fill math exactly, then verified with the
//     kit's own grade-local).
//   - max_slippage_bps 300 bounds the fill against the latest close, so a
//     gap open more than 3% away from the close we decided on is rejected
//     rather than filled.
//   - No clock, no environment, no randomness: the same bars always give the
//     same orders, so two executions produce byte-identical action logs.
//
// Dev-window result (kit grade-local, see README): net PnL +$33.47,
// 64 filled trades, max drawdown 1.79%.

import * as readline from "node:readline";

// --- strategy parameters (basis points unless noted) ---
const DIP_BPS = 25; // buy when the 15m close return is at or below -25 bps
const RISE_BPS = 100; // sell when the 15m close return is at or above +100 bps
const TAKE_PROFIT_BPS = 120; // sell when position PnL vs avg cost >= +120 bps
const STOP_LOSS_BPS = 150; // sell when position PnL vs avg cost <= -150 bps
const HAND_QUOTE_UNITS = 100_000_000n; // $100 per hand (micro-USDC)
const CAP_QUOTE_UNITS = 999_000_000n; // $999 max position value at latest close
const MAX_SLIPPAGE_BPS = 300;
const WINDOW_BARS = 15; // dip/rise lookback in bars

const SYMBOL = "CBBTC";

// Floor division for BigInt (matches the offline tuner's Python // on bps
// ratios, which can be negative): truncating division would round -250.1 to
// -250 instead of -251 and flip a threshold decision at the boundary.
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b === 0n || (a >= 0n) === (b >= 0n) ? q : q - 1n;
}

// What qty of the symbol is worth at price p, in quote units (truncating,
// all values non-negative): qty * p * 10^quote_scale / 10^(qty_scale +
// price_scale). Scales are read from hello.
function makeValueFn(quoteScale: number, qtyScale: number, priceScale: number) {
  const num = 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(qtyScale + priceScale);
  return (qty: bigint, price: bigint): bigint => (qty * price * num) / den;
}

// Average cost as a price, from a position's cost (quote units) and qty:
// cost * 10^(qty_scale + price_scale) / (qty * 10^quote_scale). Scales are
// read from hello, so nothing about the symbol's decimals is assumed.
function makeAvgCostFn(quoteScale: number, qtyScale: number, priceScale: number) {
  const num = 10n ** BigInt(qtyScale + priceScale);
  const den = 10n ** BigInt(quoteScale);
  return (cost: bigint, qty: bigint): bigint => (cost * num) / (qty * den);
}

type Order = {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let valueFn: ((qty: bigint, price: bigint) => bigint) | null = null;
  let avgCostFn: ((cost: bigint, qty: bigint) => bigint) | null = null;
  let warmupBars = 0;
  let nextId = 1;
  const closes: bigint[] = [];

  const freshId = (): string => `o${nextId++}`;

  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      const hello = msg as unknown as {
        capital: { quote_scale: number };
        symbols: { symbol: string; price_scale: number; qty_scale: number }[];
        warmup_bars?: number;
      };
      const sym = hello.symbols.find((s) => s.symbol === SYMBOL) ?? hello.symbols[0];
      valueFn = makeValueFn(hello.capital.quote_scale, sym.qty_scale, sym.price_scale);
      avgCostFn = makeAvgCostFn(hello.capital.quote_scale, sym.qty_scale, sym.price_scale);
      warmupBars = hello.warmup_bars ?? 0;
      continue;
    }
    if (msg.type === "done") break;
    if (msg.type !== "batch") continue;

    const batch = msg as unknown as {
      seq: number;
      bars: { symbol: string; c: string }[];
      account: {
        cash_quote_units: string;
        positions: { symbol: string; qty: string; cost_quote_units: string }[];
      };
    };
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const orders: Order[] = [];
    if (bar !== undefined && valueFn !== null && batch.seq >= warmupBars) {
      const close = BigInt(bar.c);
      closes.push(close);
      if (closes.length > WINDOW_BARS) {
        const c15 = closes[closes.length - 1 - WINDOW_BARS];
        const ret15 = floorDiv((close - c15) * 10000n, c15);
        const cash = BigInt(batch.account.cash_quote_units);
        const pos = batch.account.positions.find((p) => p.symbol === SYMBOL);
        const qty = pos !== undefined ? BigInt(pos.qty) : 0n;
        if (qty > 0n && pos !== undefined && avgCostFn !== null) {
          // Average cost as a price, from the position's cost and quantity.
          const cost = BigInt(pos.cost_quote_units);
          const avgCost = avgCostFn(cost, qty);
          const pnlBps = floorDiv((close - avgCost) * 10000n, avgCost);
          if (ret15 >= BigInt(RISE_BPS) || pnlBps >= BigInt(TAKE_PROFIT_BPS) || pnlBps <= -BigInt(STOP_LOSS_BPS)) {
            orders.push({ side: "sell", client_id: freshId(), symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
          } else if (ret15 <= -BigInt(DIP_BPS)) {
            // Dip persists: add a hand while the position stays under the cap.
            const heldValue = valueFn(qty, close);
            if (CAP_QUOTE_UNITS - heldValue >= HAND_QUOTE_UNITS && HAND_QUOTE_UNITS <= cash) {
              orders.push({ side: "buy", client_id: freshId(), symbol: SYMBOL, notional_quote_units: HAND_QUOTE_UNITS.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
            }
          }
        } else if (ret15 <= -BigInt(DIP_BPS) && HAND_QUOTE_UNITS <= cash) {
          orders.push({ side: "buy", client_id: freshId(), symbol: SYMBOL, notional_quote_units: HAND_QUOTE_UNITS.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    } else if (bar !== undefined) {
      // Warm-up batch (or hello not yet seen): still record the close so the
      // 15-minute window is warm when trading opens.
      closes.push(BigInt(bar.c));
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
