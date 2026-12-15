// SURGE paper bot for pump.fun replay (hello, batch, orders, slot protocol).
// Deterministic, no dependencies beyond the vendored kit shim, paper only.
// Measured idea: start tiny on a violent, broad buy burst, bank partial
// trims early, pyramid only into a winner still near its high with fresh
// inflow, exit wide enough not to sell noise. Half-size pace probes insure
// the >=20 round-trip guardrail when selective entries lag segment pace.

import { runBot, type Batch, type BotState, type Curve, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry selectivity (variant knobs; one assignment per line).
const BURST_SOL = 14.0;
const MIN_BUYERS = 12;
const MAX_BUYER_SHARE = 0.35;
const MAX_SELL_SHARE = 0.45;
const REAL_MIN_SOL = 16.0;
const REAL_MAX_SOL = 34.0;
const NEAR_HIGH = 0.90;
const MIN_AGE_SLOTS = 50;
const START_SOL = 0.04;
const MIN_TICKET_SOL = 0.035;
const BUY_SLIPPAGE_BPS = 400;

// Pyramid into winners, half the old spec size and later.
const PYR1_RATIO = 0.12;
const PYR1_SOL = 0.25;
const PYR2_RATIO = 0.30;
const PYR2_SOL = 0.40;
const PYR_NEAR_HIGH = 0.92;
const PYR_DEPTH_SHARE = 0.72;
const MAX_COST_SOL = 0.70;

// Exits: bank early, otherwise wide.
const TRIM1_RATIO = 0.40;
const TRIM2_RATIO = 0.80;
const TRIM3_RATIO = 1.80;
const TRIM4_RATIO = 3.50;
const FAST_FAIL_RATIO = -0.14;
const FAST_FAIL_SLOTS = 80;
const STOP_RATIO = -0.30;
const TRAIL_PCT = 0.32;
const TRAIL_PCT_BIG = 0.40;
const GRAD_TRIM_REAL = 68.0;
const GRAD_EXIT_REAL = 78.0;
const DEAD_HOLD_SLOTS = 2400;
const MAX_HOLD_SLOTS = 4000;
const HARD_HOLD_SLOTS = 6000;
const REENTRY_COOLDOWN = 600;

// Pace probes for the round-trip guardrail.
const PROBE_SOL = 0.012;
const PROBE_BURST_SOL = 1.5;
const PROBE_MIN_BUYERS = 4;
const PROBE_REAL_MIN = 5.0;
const PROBE_REAL_MAX = 70.0;
const PROBE_NEAR_HIGH = 0.80;
const PROBE_MAX_CONCURRENT = 3;
const PROBE_PACE_SLACK = 0.0;
const PROBE_DEAD_HOLD = 1200;
const PROBE_STOP_RATIO = -0.20;
const PROBE_START_FRAC = 0.45;
const SEGMENT_SLOTS = 100800;
const SEGMENT_RT_TARGET = 36.0;

interface TradeTick { slot: number; signed: number; buyer: string | null; gross: number }

class Coin {
  created: number | null;
  firstSeen: number;
  trades: TradeTick[] = [];
  highs: { slot: number; price: number }[] = [];

  constructor(slot: number, created: number | null) {
    this.firstSeen = slot;
    this.created = created;
  }

  prune(slot: number): void {
    while (this.trades.length && this.trades[0].slot < slot - 300) this.trades.shift();
    while (this.highs.length && this.highs[0].slot < slot - 300) this.highs.shift();
  }

  notePrice(slot: number, price: number): void {
    while (this.highs.length && this.highs[this.highs.length - 1].price <= price) this.highs.pop();
    this.highs.push({ slot, price });
    this.prune(slot);
  }

  window(slot: number, span: number) {
    let net = 0, buy = 0, sell = 0;
    const perBuyer = new Map<string, number>();
    for (const t of this.trades) {
      if (t.slot < slot - span) continue;
      net += t.signed;
      if (t.signed > 0) {
        buy += t.gross;
        if (t.buyer) perBuyer.set(t.buyer, (perBuyer.get(t.buyer) ?? 0) + t.gross);
      } else sell += t.gross;
    }
    let top = 0;
    for (const v of perBuyer.values()) if (v > top) top = v;
    return { net, buy, sell, buyers: perBuyer.size, share: buy > 0 ? top / buy : 1 };
  }

  recentHigh(): number {
    return this.highs.length ? this.highs[0].price : 0;
  }
}

interface Meta {
  entrySlot: number; peakPrice: number; peakRatio: number;
  pyrStage: number; trimStage: number; gradTrimmed: boolean;
  probe: boolean; boughtSol: number;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, Meta>();
const cooldownUntil = new Map<string, number>();
let startSlot: number | null = null;
let segment = -1;
const rtCoinsSegment = new Set<string>();
let probesSegment = 0;

function priceOf(curve: Curve | undefined): number {
  if (!curve || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function newMeta(slot: number, probe: boolean): Meta {
  return { entrySlot: slot, peakPrice: 0, peakRatio: -1, pyrStage: 0,
           trimStage: 0, gradTrimmed: false, probe, boughtSol: 0 };
}

function noteFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      let meta = metas.get(f.mint);
      if (!meta) { meta = newMeta(f.decided_slot, false); metas.set(f.mint, meta); }
      meta.boughtSol += Number(f.quote_lamports) / SOL;
    } else {
      const meta = metas.get(f.mint);
      if (meta && meta.boughtSol >= 0.01) rtCoinsSegment.add(f.mint);
      if (!state.positions.has(f.mint)) {
        metas.delete(f.mint);
        cooldownUntil.set(f.mint, batch.slot + REENTRY_COOLDOWN);
      }
    }
  }
}

function noteEvents(state: BotState, batch: Batch): string[] {
  const touched = new Set<string>();
  for (const e of batch.events) {
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = new Coin(e.slot, e.event === 'CreateEvent' ? e.slot : null);
      coins.set(e.mint, coin);
    } else if (e.event === 'CreateEvent' && coin.created === null) {
      coin.created = e.slot;
    }
    if (e.event === 'TradeEvent') {
      const gross = Number(e.quote_amount || e.sol_amount || '0') / SOL;
      coin.trades.push({ slot: e.slot, signed: e.is_buy ? gross : -gross,
                         buyer: e.is_buy ? e.user : null, gross });
      coin.prune(e.slot);
      touched.add(e.mint);
    }
  }
  for (const mint of touched) {
    const price = priceOf(state.curves.get(mint));
    if (price > 0) coins.get(mint)?.notePrice(batch.slot, price);
  }
  return [...touched];
}

function exitOrders(state: BotState, slot: number, segElapsed: number,
                    pendingMints: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const trims: [number, number][] = [[TRIM1_RATIO, 0.20], [TRIM2_RATIO, 0.30],
                                     [TRIM3_RATIO, 0.40], [TRIM4_RATIO, 0.50]];
  for (const mint of [...state.positions.keys()].sort()) {
    if (pendingMints.has(mint)) continue;
    const holding = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    const price = priceOf(curve);
    if (price <= 0 || holding.token_amount <= 0n) continue;
    let meta = metas.get(mint);
    if (!meta) { meta = newMeta(slot, false); metas.set(mint, meta); }
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    const ratio = avgCost > 0 ? price / avgCost - 1 : 0;
    if (price > meta.peakPrice) meta.peakPrice = price;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const holdAge = slot - meta.entrySlot;
    const realSol = curve ? Number(curve.real_quote_reserves) / SOL : 0;
    const tokens = holding.token_amount;
    const sell = (amount: bigint, bps: number) =>
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: bps });
    const trail = meta.peakRatio >= 1.0 ? TRAIL_PCT_BIG : TRAIL_PCT;
    if (segElapsed > SEGMENT_SLOTS - 4200 || realSol >= GRAD_EXIT_REAL || ratio <= STOP_RATIO ||
        (meta.probe && (ratio <= PROBE_STOP_RATIO || holdAge >= PROBE_DEAD_HOLD))) {
      sell(tokens, 2000);
    } else if (holdAge <= FAST_FAIL_SLOTS && ratio <= FAST_FAIL_RATIO) {
      sell(tokens, 2000);
    } else if (meta.peakRatio >= 0.30 && meta.peakPrice > 0 &&
               price <= meta.peakPrice * (1 - trail)) {
      sell(tokens, 2000);
    } else if (holdAge >= HARD_HOLD_SLOTS) {
      sell(tokens, 1500);
    } else if (holdAge >= MAX_HOLD_SLOTS && ratio < 0.20) {
      sell(tokens, 1500);
    } else if (holdAge >= DEAD_HOLD_SLOTS && ratio < 0.05) {
      sell(tokens, 1500);
    } else if (realSol >= GRAD_TRIM_REAL && !meta.gradTrimmed) {
      meta.gradTrimmed = true;
      sell(tokens / 2n, 1200);
    } else if (meta.trimStage < trims.length && ratio >= trims[meta.trimStage][0]) {
      const part = BigInt(Math.floor(Number(tokens) * trims[meta.trimStage][1]));
      meta.trimStage += 1;
      if (part > 0n) sell(part, 1200);
    }
  }
  return orders;
}

function pyramidOrders(state: BotState, slot: number, pendingMints: Set<string>,
                       free: bigint, budget: number): { orders: OrderInput[]; free: bigint } {
  const orders: OrderInput[] = [];
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= budget || pendingMints.has(mint)) continue;
    const meta = metas.get(mint);
    if (!meta || meta.probe || meta.pyrStage >= 2) continue;
    const holding = state.positions.get(mint)!;
    const price = priceOf(state.curves.get(mint));
    const coin = coins.get(mint);
    if (price <= 0 || !coin) continue;
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    const ratio = avgCost > 0 ? price / avgCost - 1 : 0;
    const need = meta.pyrStage === 0 ? PYR1_RATIO : PYR2_RATIO;
    const size = meta.pyrStage === 0 ? PYR1_SOL : PYR2_SOL;
    if (ratio < need) continue;
    const high = coin.recentHigh();
    if (high <= 0 || price < PYR_NEAR_HIGH * high) continue;
    if (coin.window(slot, 20).net <= 0) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const amount = Math.min(size, PYR_DEPTH_SHARE * capSol);
    if (amount < 0.03) continue;
    if (Number(holding.cost_lamports) / SOL + amount > MAX_COST_SOL) continue;
    const lamports = BigInt(Math.round(amount * SOL));
    if (free < lamports + state.txFeeLamports()) continue;
    meta.pyrStage += 1;
    free -= lamports + state.txFeeLamports();
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }
  return { orders, free };
}

function entryCandidates(state: BotState, slot: number, touched: string[],
                         pendingMints: Set<string>, probe: boolean): string[] {
  const burstNeed = probe ? PROBE_BURST_SOL : BURST_SOL;
  const buyersNeed = probe ? PROBE_MIN_BUYERS : MIN_BUYERS;
  const realLo = probe ? PROBE_REAL_MIN : REAL_MIN_SOL;
  const realHi = probe ? PROBE_REAL_MAX : REAL_MAX_SOL;
  const near = probe ? PROBE_NEAR_HIGH : NEAR_HIGH;
  const found: [number, string][] = [];
  for (const mint of touched) {
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? -1) > slot) continue;
    const curve = state.curves.get(mint);
    const coin = coins.get(mint);
    if (!curve || curve.complete || !coin) continue;
    const born = coin.created ?? coin.firstSeen;
    if (slot - born < MIN_AGE_SLOTS) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < realLo || realSol > realHi) continue;
    const w = coin.window(slot, 60);
    if (w.net < burstNeed || w.buyers < buyersNeed) continue;
    if (w.share > MAX_BUYER_SHARE) continue;
    if (w.buy + w.sell > 0 && w.sell / (w.buy + w.sell) > MAX_SELL_SHARE) continue;
    const price = priceOf(curve);
    const high = coin.recentHigh();
    if (price <= 0 || high <= 0 || price < near * high) continue;
    found.push([-w.net, mint]);
  }
  found.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
  return found.map(([, mint]) => mint);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot === null) startSlot = slot;
    const elapsed = slot - startSlot;
    const seg = Math.floor(elapsed / SEGMENT_SLOTS);
    const segElapsed = elapsed % SEGMENT_SLOTS;
    if (seg !== segment) {
      segment = seg;
      rtCoinsSegment.clear();
      probesSegment = 0;
    }
    noteFills(state, batch);
    const touched = noteEvents(state, batch);
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const caps = state.hello.caps;
    const maxOrders = caps.max_orders_per_batch;
    const orders = exitOrders(state, slot, segElapsed, pendingMints).slice(0, maxOrders);
    if (segElapsed > SEGMENT_SLOTS - 8400) return orders;
    let free = state.freeCashLamports();
    const pyr = pyramidOrders(state, slot, pendingMints, free, maxOrders - orders.length);
    orders.push(...pyr.orders);
    free = pyr.free;
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    for (const mint of entryCandidates(state, slot, touched, pendingMints, false)) {
      if (openSlots <= 0 || orders.length >= maxOrders) break;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(START_SOL, capSol);
      if (amount < MIN_TICKET_SOL) continue;
      const lamports = BigInt(Math.round(amount * SOL));
      if (free < lamports + state.txFeeLamports()) break;
      metas.set(mint, newMeta(slot, false));
      free -= lamports + state.txFeeLamports();
      openSlots -= 1;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
    }
    // Pace probe: one half-size looser entry when round trips lag pace.
    const expected = (SEGMENT_RT_TARGET * segElapsed) / SEGMENT_SLOTS;
    const doneOrOpen = rtCoinsSegment.size + state.positions.size;
    let probesOpen = 0;
    for (const m of metas.values()) if (m.probe) probesOpen += 1;
    if (segElapsed > SEGMENT_SLOTS * PROBE_START_FRAC &&
        doneOrOpen < expected - PROBE_PACE_SLACK && probesOpen < PROBE_MAX_CONCURRENT && probesSegment < 24 &&
        openSlots > 0 && orders.length < maxOrders) {
      for (const mint of entryCandidates(state, slot, touched, pendingMints, true)) {
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(PROBE_SOL, capSol);
        if (amount < 0.011) continue;
        const lamports = BigInt(Math.round(amount * SOL));
        if (free < lamports + state.txFeeLamports()) break;
        metas.set(mint, newMeta(slot, true));
        probesSegment += 1;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
        break;
      }
    }
    return orders.slice(0, maxOrders);
  },
});
