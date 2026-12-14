// Instant-bundle second look: selective pump.fun paper bot.
//
// Idea, from the dev tape: the coins that kept going were mostly the ones whose
// bonding curve already held a lot of real SOL within a slot or two of creation
// (a launch bundle / whale entry) with almost no selling yet. Slow starters and
// later momentum chases lost after the ~1.25%-per-leg fees and 2-slot latency.
// So this bot only buys that instant-strength pattern, sizes by tier, and exits
// mechanically and early: a modest take-profit, a tight trailing stop once in
// profit, and a tight stop-loss. Holding for a moonshot was the losing variant
// in validation because dumps gap through the exit latency.
//
// Tiers (real SOL reserve at decision, age in slots since CreateEvent):
//   A: >= 21 SOL, age <= 2  -> full size (capped by the 1%-of-reserve order cap)
//   B: >= 12 SOL, age == 0  -> small size
//   C: >= 6 SOL,  age <= 2  -> tiny filler, only when the pace toward the
//                              20-coin round-trip bar is behind schedule
// Everywhere: cumulative sell volume must be <= 5% of buy volume, one entry
// per mint ever, at most 5 open positions, and new entries stop if marked
// equity falls 1.2 SOL below the 10 SOL start (capital preservation).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FEE = 0.0125; // protocol + creator fallback, per leg

const A_REAL = 21 * SOL;
const A_CAP = 0.55 * SOL;
const B_REAL = 12 * SOL;
const B_CAP = 0.035 * SOL;
const C_REAL = 6 * SOL;
const C_SIZE = 0.025 * SOL;
const MAX_AGE = 2;
const MAX_SELL_RATIO = 0.05;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 9000;

// Exit rules for A/B. C (filler) exits tighter and sooner.
const EXIT = { sl: 0.05, arm: 0.06, trail: 0.055, tp: 0.22, hold: 2500 };
const EXIT_C = { sl: 0.08, arm: 0.08, trail: 0.05, tp: 0.3, hold: 3500 };
const INACTIVE_SLOTS = 1500;
const EQUITY_STOP = 8.8 * SOL;

type Tier = 'A' | 'B' | 'C';

interface MintInfo {
  createdSlot: number | null;
  buyVol: number;
  sellVol: number;
  entered: boolean;
}

interface HeldInfo {
  tier: Tier;
  entrySlot: number;
  peakPrice: number;
  buyLamports: number;
}

const mints = new Map<string, MintInfo>();
const held = new Map<string, HeldInfo>();
const pendingTier = new Map<string, Tier>();
const roundTripped = new Set<string>();
let firstSlot: number | null = null;

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = { createdSlot: null, buyVol: 0, sellVol: 0, entered: false };
    mints.set(mint, m);
  }
  return m;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function paceNeed(elapsed: number): number {
  if (elapsed > 60000) return 24;
  if (elapsed > 40000) return 20;
  if (elapsed > 20000) return 14;
  if (elapsed > 8000) return 8;
  return 0;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const slot = batch.slot;

    // Fold fills into bookkeeping: remember tier/entry for buys, count round trips.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const tier = pendingTier.get(f.mint) ?? 'B';
        pendingTier.delete(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            tier,
            entrySlot: slot,
            peakPrice: priceOf(state, f.mint),
            buyLamports: Number(f.quote_lamports),
          });
        }
      } else {
        const h = held.get(f.mint);
        if (h && h.buyLamports >= 0.01 * SOL && !state.positions.has(f.mint)) {
          roundTripped.add(f.mint);
          held.delete(f.mint);
        }
      }
    }
    // Drop bookkeeping for positions that vanished (complete/flatten closes).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
      }
    }

    // Track cumulative flow per mint from this batch's events.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const m = info(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const amt = Number(e.quote_amount);
        if (e.is_buy) m.buyVol += amt;
        else m.sellVol += amt;
        touched.add(e.mint);
      }
    }

    // Bound memory on long windows: entry only ever looks at mints created
    // within the last few slots, so stale flow records can go.
    if (batch.seq % 500 === 499) {
      for (const [mint, m] of mints) {
        if (!held.has(mint) && (m.createdSlot === null || m.createdSlot < slot - 100)) mints.delete(mint);
      }
    }

    const orders: OrderInput[] = [];
    const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));

    // --- exits first: mechanical, no discretion ---
    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const h = held.get(mint);
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      if (h) h.peakPrice = Math.max(h.peakPrice, price);
      const cost = Number(pos.cost_lamports);
      const mark = Number(pos.token_amount) * price * (1 - FEE);
      const ret = cost > 0 ? mark / cost - 1 : 0;
      const peakRet = h && cost > 0 ? (Number(pos.token_amount) * h.peakPrice * (1 - FEE)) / cost - 1 : ret;
      const rule = h?.tier === 'C' ? EXIT_C : EXIT;
      const age = h ? slot - h.entrySlot : 0;
      const curve = state.curves.get(mint);
      const inactive = curve ? slot - curve.reserves_slot : 0;
      const shouldExit =
        ret >= rule.tp ||
        ret <= -rule.sl ||
        (peakRet >= rule.arm && h !== undefined && price <= h.peakPrice * (1 - rule.trail)) ||
        (h !== undefined && age >= rule.hold) ||
        (h !== undefined && age >= 100 && inactive >= INACTIVE_SLOTS);
      if (shouldExit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingMints.add(mint);
      }
    }

    // --- entries ---
    const committed = state.committedPositionCount();
    if (committed >= state.hello.caps.max_open_positions) return orders;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return orders;

    // Marked equity for the capital-preservation stop.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      equity += Number(pos.token_amount) * priceOf(state, mint) * (1 - FEE);
    }
    if (equity < EQUITY_STOP) return orders;

    const barProgress = roundTripped.size + state.positions.size;
    const need = paceNeed(slot - firstSlot);

    interface Cand { mint: string; tier: Tier; amount: number; real: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      const m = info(mint);
      if (m.entered || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (m.createdSlot === null) continue;
      const age = slot - m.createdSlot;
      if (age < 0 || age > MAX_AGE) continue;
      if (m.buyVol <= 0 || m.sellVol / m.buyVol > MAX_SELL_RATIO) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const real = Number(curve.real_quote_reserves);
      const maxBuy = Number(state.maxBuyLamports(mint));
      let tier: Tier | null = null;
      let amount = 0;
      if (real >= A_REAL) {
        tier = 'A';
        amount = Math.min(A_CAP, maxBuy * 0.95);
      } else if (real >= B_REAL && age === 0) {
        tier = 'B';
        amount = Math.min(B_CAP, maxBuy * 0.65);
      } else if (real >= C_REAL && barProgress < need) {
        tier = 'C';
        amount = Math.min(C_SIZE, maxBuy * 0.95);
      }
      if (!tier || amount < 0.012 * SOL) continue;
      cands.push({ mint, tier, amount: Math.floor(amount), real });
    }
    // Strongest curves first; A-tier naturally sorts ahead of B/C by reserve.
    cands.sort((a, b) => b.real - a.real);

    let slotsFree = state.hello.caps.max_open_positions - committed;
    for (const c of cands) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (Number(state.freeCashLamports()) < c.amount + 0.2 * SOL) break;
      info(c.mint).entered = true;
      pendingTier.set(c.mint, c.tier);
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(c.amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      slotsFree -= 1;
    }
    return orders;
  },
});
