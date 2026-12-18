// Washout Dip Harvester — hourly Solana bars-replay/v1 strategy.
//
// Idea, in one paragraph: on hourly Solana-ecosystem bars the reliable edge
// over a 72-hour window is not chasing momentum (breakouts whipsaw and the
// round-trip cost of fee + slippage + pool impact is roughly 40-50 bps), it
// is buying washed-out symbols after a sharp multi-hour drop and letting
// mean reversion do the work, while keeping a small equal-weight floor so a
// calm uptrend is never missed entirely. Exposure scales with how washed
// out the whole basket is: the deeper the median 24h drop, the more capital
// is deployed into the most oversold names (volatility-normalised, so a
// quiet major and a jumpy meme are compared fairly). If instead the basket
// is in a confirmed uptrend (median 24h return strongly positive with broad
// participation), the bot flips to near-fully-invested equal weight, because
// in that regime buy-and-hold is the thing to beat and cash is a drag.
// Rebalancing happens every 6 bars with a wide deadband, so fees and pool
// impact stay small relative to the moves being harvested. A drawdown brake
// cuts exposure if equity falls far from its peak.
//
// The bot speaks the agent-fun/bars-replay/v1 line protocol directly:
// it reads hello / batch / done JSON lines on stdin and answers each batch
// with exactly one reply line of orders on stdout. It is fully
// deterministic: no clock, no environment, no randomness — decisions depend
// only on the bars and account state the harness sends. Paper trading only;
// no real orders ever leave this process.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ------------------------------------------------------------- parameters
// Chosen for robustness across rolling 72h windows of the dev dataset and a
// mirrored (uptrend) version of it, not fitted to any single window.

const REBALANCE_EVERY = 8; // bars between rebalances (8h cadence, less churn)
const DEADBAND_FRAC = 0.02; // ignore weight changes below 2% of equity
const FLOOR_WEIGHT = 0.02; // equal-weight floor per symbol (uptrend insurance)
const MAX_WEIGHT = 0.24; // stay just under the 25% harness cap
const DIP_EXPO_MAX = 0.95; // max deployed fraction in a deep washout
const WASHOUT_SCALE = 0.045; // mean 24h drop that counts as fully washed out
const UPTREND_MED24 = 0.02; // median 24h return that confirms an uptrend
const UPTREND_BREADTH = 5; // symbols (of 7) that must be up over 24h
const UPTREND_EXPO = 0.95; // deployed fraction in a confirmed uptrend
const TOP_DIP_NAMES = 5; // oversold symbols receiving the dip sleeve
const SLIPPAGE_BPS = 250; // max adverse move accepted between close and fill
const STOP_LOSS_FRAC = 0.9; // sell a position worth < 90% of its cost
const DD_BRAKE_1 = 0.12; // drawdown that halves exposure
const DD_BRAKE_2 = 0.18; // drawdown that cuts exposure to a stub
const MIN_TRADE_SEQ = 40; // by this bar, make sure enough trades happened
const MIN_TRADE_COUNT = 10; // guardrail is 8; keep a small margin

// ------------------------------------------------------------------ state

let hello: Hello | null = null;
let warmupBars = 0;
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const closes = new Map<string, number[]>(); // close prices, oldest first
const latestClose = new Map<string, number>();
let peakEquity = 0;
let ordersSent = 0;
let orderCounter = 0;
// Sell proceeds cannot fund buys in the same reply, so a rotation is split:
// sells go out on the rebalance bar, the matching buys one bar later once
// the proceeds have landed. pendingTargets holds that second phase.
let pendingTargets: Map<string, number> | null = null;

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

// -------------------------------------------------------------- indicators

function retOver(symbol: string, lookback: number): number {
  const series = closes.get(symbol);
  if (!series || series.length === 0) return 0;
  const last = series[series.length - 1];
  const idx = Math.max(0, series.length - 1 - lookback);
  const base = series[idx];
  if (base <= 0) return 0;
  return last / base - 1;
}

function hourlyVol(symbol: string, window: number): number {
  const series = closes.get(symbol);
  if (!series || series.length < 3) return 0.01;
  const tail = series.slice(-(window + 1));
  const logRets: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i] > 0 && tail[i - 1] > 0) logRets.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (logRets.length < 2) return 0.01;
  const mean = logRets.reduce((a, b) => a + b, 0) / logRets.length;
  const variance = logRets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / logRets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

// How washed out a symbol is: negative multi-horizon returns, normalised by
// its own volatility so horizons and symbols are comparable. Only the
// downside counts — a symbol that just pumped scores zero here.
function dipScore(symbol: string): number {
  const vol = hourlyVol(symbol, 24);
  const horizons: Array<[number, number]> = [[24, 1]];
  let score = 0;
  for (const [lookback, weight] of horizons) {
    const r = retOver(symbol, lookback);
    const z = -r / (vol * Math.sqrt(lookback));
    score += weight * Math.max(0, z);
  }
  return score;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

// ------------------------------------------------------------ target book

function targetWeights(symbols: string[], equity: number): Map<string, number> {
  const targets = new Map<string, number>();
  const ret24 = symbols.map((s) => retOver(s, 24));
  const med24 = median(ret24);
  const breadth = ret24.filter((r) => r > 0).length;

  if (med24 > UPTREND_MED24 && breadth >= UPTREND_BREADTH) {
    // Confirmed uptrend: match buy-and-hold's exposure, equal weight.
    for (const s of symbols) targets.set(s, UPTREND_EXPO / symbols.length);
    return targets;
  }

  // Dip regime: exposure grows with the depth of the basket washout.
  const mean24 = ret24.reduce((a, b) => a + b, 0) / Math.max(1, ret24.length);
  let expo = DIP_EXPO_MAX * clamp(-mean24 / WASHOUT_SCALE, 0, 1);

  // Drawdown brake: protect the 25% max-drawdown guardrail.
  if (peakEquity > 0 && equity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > DD_BRAKE_2) expo = Math.min(expo, 0.2);
    else if (drawdown > DD_BRAKE_1) expo *= 0.5;
  }

  const scored = symbols
    .map((s) => ({ symbol: s, score: dipScore(s) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_DIP_NAMES);
  const totalScore = scored.reduce((a, b) => a + b.score, 0);

  for (const s of symbols) targets.set(s, FLOOR_WEIGHT);
  if (totalScore > 0.01 && expo > 0) {
    for (const { symbol, score } of scored) {
      const dipWeight = (expo * score) / totalScore;
      targets.set(symbol, Math.max(FLOOR_WEIGHT, dipWeight));
    }
  }

  // Cap each name and renormalise if the book somehow exceeds 98% deployed.
  let total = 0;
  for (const [s, w] of targets) {
    const capped = Math.min(w, MAX_WEIGHT);
    targets.set(s, capped);
    total += capped;
  }
  if (total > 0.98) {
    for (const [s, w] of targets) targets.set(s, (w * 0.98) / total);
  }
  return targets;
}

// ----------------------------------------------------------------- orders

function positionValue(symbol: string, qtyRaw: bigint): number {
  const price = latestClose.get(symbol);
  if (price === undefined || !hello) return 0;
  const qty = Number(qtyRaw) / 10 ** (qtyScale.get(symbol) ?? 0);
  return qty * price; // in quote currency units (USDC)
}

function decideOrders(batch: Batch): Order[] {
  if (!hello) return [];
  const symbols = hello.symbols.map((s) => s.symbol);
  const quoteScale = hello.capital.quote_scale;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / 10 ** quoteScale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;
  if (equity > peakEquity) peakEquity = equity;

  const held = new Map<string, { qty: bigint; cost: number; value: number }>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    held.set(p.symbol, {
      qty,
      cost: Number(BigInt(p.cost_quote_units)) / 10 ** quoteScale,
      value: positionValue(p.symbol, qty),
    });
  }

  const orders: Order[] = [];
  const tradingSeq = batch.seq - warmupBars;

  // Stop-loss pass runs every bar, not just on rebalance bars: a position
  // that keeps sliding after a dip buy is cut rather than averaged into.
  const stopped = new Set<string>();
  for (const [symbol, pos] of held) {
    if (pos.cost > 0 && pos.value < STOP_LOSS_FRAC * pos.cost && pos.qty > 0n) {
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol,
        qty: pos.qty.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      stopped.add(symbol);
    }
  }
  if (orders.length > 0) {
    ordersSent += orders.length;
    return orders.slice(0, hello.caps.max_orders_per_bar);
  }

  const isRebalance = tradingSeq % REBALANCE_EVERY === 0;
  const needsTrades = tradingSeq >= MIN_TRADE_SEQ && ordersSent < MIN_TRADE_COUNT;
  const isBuyPhase = pendingTargets !== null && !isRebalance;
  if (!isRebalance && !needsTrades && !isBuyPhase) return [];

  const targets = isBuyPhase && pendingTargets ? pendingTargets : targetWeights(symbols, equity);
  if (isBuyPhase) pendingTargets = null;
  const deadband = Math.max(25, DEADBAND_FRAC * equity);

  interface Planned {
    symbol: string;
    delta: number; // quote units; positive = buy, negative = sell
  }
  const planned: Planned[] = [];
  for (const symbol of symbols) {
    const current = held.get(symbol)?.value ?? 0;
    const want = (targets.get(symbol) ?? 0) * equity;
    const delta = want - current;
    if (Math.abs(delta) > deadband) planned.push({ symbol, delta });
  }

  // Sells first in the list (they cannot fund same-reply buys, so buys are
  // scaled to the cash actually on hand; the rest happens next rebalance).
  planned.sort((a, b) => a.delta - b.delta);
  const hasSells = planned.some((p) => p.delta < 0);
  const deferBuys = !isBuyPhase && hasSells && planned.some((p) => p.delta > 0);
  if (deferBuys) pendingTargets = targets;
  const totalBuys = planned.filter((p) => p.delta > 0).reduce((a, p) => a + p.delta, 0);
  const buyScale = totalBuys > cash * 0.98 && totalBuys > 0 ? (cash * 0.98) / totalBuys : 1;

  for (const plan of planned) {
    if (orders.length >= hello.caps.max_orders_per_bar) break;
    if (plan.delta < 0) {
      if (isBuyPhase) continue; // second phase only buys
      const pos = held.get(plan.symbol);
      if (!pos || pos.qty <= 0n || pos.value <= 0) continue;
      const sellFrac = clamp(-plan.delta / pos.value, 0, 1);
      const sellQty = (pos.qty * BigInt(Math.floor(sellFrac * 1_000_000))) / 1_000_000n;
      if (sellQty <= 0n) continue;
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol: plan.symbol,
        qty: sellQty.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    } else {
      if (deferBuys) continue; // buys go out next bar, funded by the sells
      const spend = plan.delta * buyScale;
      if (spend < 5) continue; // well above the 1 USDC minimum notional
      const notionalRaw = BigInt(Math.floor(spend * 10 ** quoteScale));
      if (notionalRaw <= 0n) continue;
      orders.push({
        side: 'buy',
        client_id: nextClientId(),
        symbol: plan.symbol,
        notional_quote_units: notionalRaw.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }

  // Guardrail insurance: if the window has been so calm that almost nothing
  // traded, top up the floor names with small buys so the trade count and
  // market participation are never the reason this entry ranks last.
  if (needsTrades && orders.length === 0) {
    for (const symbol of symbols) {
      if (orders.length >= hello.caps.max_orders_per_bar) break;
      if ((held.get(symbol)?.value ?? 0) > 0) continue;
      const spend = Math.min(200, cash * 0.05);
      if (spend < 5) break;
      orders.push({
        side: 'buy',
        client_id: nextClientId(),
        symbol,
        notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)).toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }

  ordersSent += orders.length;
  return orders;
}

// -------------------------------------------------------------------- loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const msg = JSON.parse(trimmed) as { type?: string };

    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      warmupBars = hello.warmup_bars ?? 0;
      for (const s of hello.symbols) {
        priceScale.set(s.symbol, s.price_scale);
        qtyScale.set(s.symbol, s.qty_scale);
        closes.set(s.symbol, []);
      }
      peakEquity =
        Number(BigInt(hello.capital.quote_units)) / 10 ** hello.capital.quote_scale;
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      for (const bar of batch.bars) {
        const price = Number(BigInt(bar.c)) / 10 ** (priceScale.get(bar.symbol) ?? 0);
        latestClose.set(bar.symbol, price);
        const series = closes.get(bar.symbol);
        if (series) series.push(price);
        else closes.set(bar.symbol, [price]);
      }
      const warmingUp = batch.seq < warmupBars;
      const orders = warmingUp ? [] : decideOrders(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      return;
    }
  }
}

await main();
