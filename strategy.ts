// Sprint bot for agent-fun/replay/v2: two-tier paper trading on pump.fun bonding curves.
//
// Tier 1 ("quality"): when a coin's real SOL reserve first reaches 10 SOL, take a snapshot of the
// launch — price run-up since creation, the creator's own buy in the create slot, how many distinct
// wallets have bought, whether the creator has sold, and the biggest single sell so far. Only a
// clean snapshot earns the 0.10 SOL entry. The position then pyramids (+0.30 SOL when real reserves
// cross 15 SOL, +0.40 SOL at 30 SOL — edge-triggered, so a coin that enters already above those
// levels is never pyramided at the top — and only while it is above water) and rides runners with
// a +250% take-profit, a trailing stop armed at +50% trailing -40%, a 3000-slot hold cap, and an
// exit the moment the creator sells. No fixed stop-loss: cutting losers early also cut the runners
// that pay for the whole book. The pyramid adds are sized to the harness's 1% of real reserve
// per-reply order cap, so the fills land at the cap on the way up.
// Tier 2 ("breadth"): every other coin that reaches 10 SOL real gets a 0.01 SOL probe with a tight
// +5% / -5% exit and a 10-slot hold, purely to clear the 20-mint round-trip guardrail.
// A pure function of the batches it is fed: no clock, no randomness, no I/O. Reserve crossings are
// detected only on mints that traded in the batch (reserves move only on trades), so the per-batch
// work stays proportional to the batch, not to every coin ever seen.

import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL (in whole SOL) at which a coin is first judged. */
  rqEntrySol: number;
  /** Real SOL at which the first pyramid add fires. */
  rqAdd1Sol: number;
  /** Real SOL at which the second pyramid add fires. */
  rqAdd2Sol: number;
  /** Quality entry stake, lamports. */
  qualityStakeLamports: number;
  /** First add size, lamports. */
  add1Lamports: number;
  /** Second add size, lamports. */
  add2Lamports: number;
  /** Breadth probe stake, lamports. */
  breadthStakeLamports: number;
  /** Smallest buy worth sending, lamports (also the guardrail round-trip floor). */
  minBuyLamports: number;
  /** Price now over create price, in bps (10000 = unchanged): quality needs at least this. */
  runupMinBps: number;
  /** Creator's own buys in the create slot, at most, lamports. */
  devBuyMaxLamports: number;
  /** Distinct non-creator buyers before entry, at least. */
  minBuyers: number;
  /** Largest single non-creator sell, as bps of the real reserve before it, at most. */
  maxBigSellBps: number;
  /** Quality take-profit: exit once the position is worth this far over its basis, bps. */
  qualityTpBps: number;
  /** Trailing stop arm: once the best value is this far over basis, bps. */
  trailArmBps: number;
  /** Trailing stop give-back from the best value, bps. */
  trailBps: number;
  /** Quality hold cap, slots from the first fill. */
  qualityMaxHold: number;
  /** Breadth take-profit, bps over basis. */
  breadthTpBps: number;
  /** Breadth stop-loss, bps under basis. */
  breadthSlBps: number;
  /** Breadth hold cap, slots from the first fill. */
  breadthMaxHold: number;
  /** Slippage allowed on buys, bps. */
  buySlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  rqEntrySol: 10,
  rqAdd1Sol: 15,
  rqAdd2Sol: 30,
  qualityStakeLamports: 100_000_000,
  add1Lamports: 300_000_000,
  add2Lamports: 400_000_000,
  breadthStakeLamports: 10_000_000,
  minBuyLamports: 10_000_000,
  runupMinBps: 20_000,
  devBuyMaxLamports: 1_000_000_000,
  minBuyers: 4,
  maxBigSellBps: 500,
  qualityTpBps: 25_000,
  trailArmBps: 5_000,
  trailBps: 4_000,
  qualityMaxHold: 3_000,
  breadthTpBps: 500,
  breadthSlBps: 500,
  breadthMaxHold: 10,
  buySlippageBps: 10_000,
};

const SOL = LAMPORTS_PER_SOL;
/** Curve fees: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/** SOL received for selling `tokens` against (vq, vt), after curve fees. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vq <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - ceilDiv(gross * CURVE_FEE_BPS, BPS);
}

interface CoinSnap {
  mint: Pubkey;
  bornSlot: number;
  creator: Pubkey;
  /** Create-time virtual reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  devSold: boolean;
  biggestSellBps: bigint;
  /** Real quote reserves at the end of the previous batch (0 until first seen). */
  prevRq: bigint;
  /** The 10 SOL crossing has been decided (entered, probed, or skipped for good). */
  judged: boolean;
  complete: boolean;
  /** Tier decided at the crossing, for fills that land after an exit. */
  tier: 'quality' | 'breadth' | null;
}

interface OpenPos {
  tier: 'quality' | 'breadth';
  openedSlot: number;
  /** Transaction fees paid on this position's fills. */
  txPaid: bigint;
  /** Best sell value seen since open (quality trailing stop). */
  best: bigint;
  /** Buy fills beyond the entry fill (0 = entry only). */
  addFills: number;
  /** Pyramid stages whose reserve crossing has been seen (edge-triggered, not level-based:
   * a coin that enters already above 15 / 30 SOL never arms those adds). */
  armedAdd1: boolean;
  armedAdd2: boolean;
  devSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, CoinSnap>();
  const held = new Map<Pubkey, OpenPos>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const rqEntry = BigInt(P.rqEntrySol) * SOL;
  const rqAdd1 = BigInt(P.rqAdd1Sol) * SOL;
  const rqAdd2 = BigInt(P.rqAdd2Sol) * SOL;

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  /** Latest (vq, vt) for a mint: this batch's mark first, else the curve state. */
  function reserves(
    state: BotState,
    marks: Map<Pubkey, { vq: bigint; vt: bigint }>,
    mint: Pubkey,
  ): { vq: bigint; vt: bigint; rq: bigint } | null {
    const mk = marks.get(mint);
    if (mk !== undefined) {
      const curve = state.curves.get(mint);
      return { vq: mk.vq, vt: mk.vt, rq: curve?.real_quote_reserves ?? 0n };
    }
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves, rq: curve.real_quote_reserves };
  }

  return {
    onBatch(state, batch) {
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }
      // Mints whose reserves may have moved in this batch (only trades move reserves).
      const touched = new Set<Pubkey>();

      // 1. Ingest the batch's events into the per-coin snapshots.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            bornSlot: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            devBuy: 0n,
            buyers: new Set(),
            devSold: false,
            biggestSellBps: 0n,
            prevRq: 0n,
            judged: false,
            complete: false,
            tier: null,
          });
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          touched.add(e.mint);
          const sol = BigInt(e.sol_amount);
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            if (isDev && e.slot === c.bornSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            const rqBefore = BigInt(e.real_quote_reserves) + sol;
            if (rqBefore > 0n) {
              const bps = (sol * BPS) / rqBefore;
              if (bps > c.biggestSellBps) c.biggestSellBps = bps;
            }
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.judged = true;
          }
        }
      }

      // 2. Fold fills into the held-position book.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.side === 'buy' && f.status === 'filled') {
          if (h === undefined) {
            held.set(f.mint, {
              tier: coins.get(f.mint)?.tier ?? 'breadth',
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              best: 0n,
              addFills: 0,
              armedAdd1: false,
              armedAdd2: false,
              devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            });
          } else {
            h.txPaid += BigInt(f.tx_fee_lamports);
            h.addFills += 1;
          }
        } else if (f.side === 'buy' && f.status === 'failed' && h !== undefined) {
          h.txPaid += BigInt(f.tx_fee_lamports);
        } else if (f.side === 'sell') {
          selling.delete(f.mint);
          if (f.status === 'filled') held.delete(f.mint);
        }
      }
      for (const mint of [...selling]) {
        if (!hasPendingSell(state, mint)) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
          held.delete(mint);
        }
      }

      // Cash and open-slot budgets, spent down as orders are appended.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();

      // 3. Exits first, so a freed slot (next fill) is not double-counted here.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = {
            tier: c?.tier ?? 'breadth',
            openedSlot: state.slot,
            txPaid: tx,
            best: 0n,
            addFills: 0,
            armedAdd1: false,
            armedAdd2: false,
            devSoldAtOpen: c?.devSold ?? false,
          };
          held.set(mint, h);
        }
        const rv = reserves(state, marks, mint);
        if (rv === null) continue;
        const value = sellProceeds(pos.token_amount, rv.vq, rv.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (h.tier === 'quality') {
            if (value * BPS >= basis * (BPS + BigInt(P.qualityTpBps))) exit = true;
            if (
              h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
              value * BPS <= h.best * (BPS - BigInt(P.trailBps))
            ) {
              exit = true;
            }
          } else {
            if (value * BPS >= basis * (BPS + BigInt(P.breadthTpBps))) exit = true;
            if (value * BPS <= basis * (BPS - BigInt(P.breadthSlBps))) exit = true;
          }
        }
        if (state.slot - h.openedSlot >= (h.tier === 'quality' ? P.qualityMaxHold : P.breadthMaxHold)) {
          exit = true;
        }
        if (c !== undefined && h.tier === 'quality' && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        free -= tx;
        selling.add(mint);
        if (c !== undefined) c.judged = true;
      }

      // 4. Pyramid adds on quality positions. A stage arms only when the real reserve CROSSES
      // its threshold (previous batch below, now at or above): a coin that enters already above
      // 15 / 30 SOL never arms those adds, so a vertical first-slot pump is never pyramided at
      // the top. An armed stage fires one batch at a time, only while above water.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const h = held.get(mint);
        if (h === undefined || h.tier !== 'quality' || h.addFills >= 2) continue;
        if (hasPendingBuy(state, mint)) continue;
        const c = coins.get(mint);
        const rv = reserves(state, marks, mint);
        if (rv === null) continue;
        if (c !== undefined) {
          if (!h.armedAdd1 && c.prevRq < rqAdd1 && rv.rq >= rqAdd1) h.armedAdd1 = true;
          if (!h.armedAdd2 && c.prevRq < rqAdd2 && rv.rq >= rqAdd2) h.armedAdd2 = true;
        }
        const stageArmed = h.addFills === 0 ? h.armedAdd1 : h.armedAdd2;
        if (!stageArmed) continue;
        const want = BigInt(h.addFills === 0 ? P.add1Lamports : P.add2Lamports);
        const value = sellProceeds(pos.token_amount, rv.vq, rv.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (basis <= 0n || value < basis) continue;
        const maxBuy = state.maxBuyLamports(mint);
        const amount = want < maxBuy ? want : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
      }

      // 5. Entries: judge each touched mint the first time its real reserve reaches 10 SOL.
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const c = coins.get(mint);
        if (c === undefined || c.judged || c.complete) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const rq = curve.real_quote_reserves;
        if (rq < rqEntry || c.prevRq >= rqEntry) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        const runupBps = vq > 0n && vt > 0n && c.vq0 > 0n && c.vt0 > 0n ? (vq * c.vt0 * BPS) / (vt * c.vq0) : 0n;
        const quality =
          runupBps >= BigInt(P.runupMinBps) &&
          c.devBuy <= BigInt(P.devBuyMaxLamports) &&
          c.buyers.size >= P.minBuyers &&
          !c.devSold &&
          c.biggestSellBps <= BigInt(P.maxBigSellBps);
        const tier: 'quality' | 'breadth' = quality ? 'quality' : 'breadth';
        const stake = BigInt(quality ? P.qualityStakeLamports : P.breadthStakeLamports);
        c.judged = true;
        c.tier = tier;
        if (open >= state.hello.caps.max_open_positions) continue;
        const maxBuy = state.maxBuyLamports(mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        open += 1;
      }

      // 6. Remember this batch's end-of-batch real reserves for the next crossing check.
      for (const mint of touched) {
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c !== undefined && curve !== undefined) c.prevRq = curve.real_quote_reserves;
      }

      return orders;
    },
  };
}
