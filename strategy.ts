// Slow-build scalper for the pump.fun replay: one small buy per coin, bank
// most of it on the first small rise, let a short-lived runner chase the
// rest, and never let a dead coin jam a slot. Written from scratch for this
// entry (no baseline code reused); the interface (runBot/BotState) is the
// kit SDK's, and the engine model is the kit's own local simulator.
//
// What the dev data shows (measured 27 Nov 2026, 1222 mints, 128k events):
//   - a coin's price typically spikes +40% (median max) soon after creation,
//     then bleeds back to ~its create price (median final return ~0%); only
//     ~7% of coins end above an early entry price, so holding loses;
//   - the spike is mostly over by the time real reserves reach 2 SOL, and
//     most coins reach 1 SOL of real reserves within their first few trades,
//     so a buy at real >= 1 SOL with a <= +25% rise cap selects the slower
//     builds and skips the one-trade wonders (a coin that needed >= 2 trades
//     to reach 1 SOL performs measurably better than one that got there in 1);
//   - fees are 95+30 bps per side plus 105k lamports per order, so a round
//     trip costs ~3% of stake; the 0.01 SOL round-trip floor plus the 1% of
//     real-reserves size cap fix the stake at 0.012 SOL (one buy at real
//     >= 1 SOL).
//   - selling 70% at +5% and letting the 30% runner ride to +60% (or a
//     15% giveback / 500-slot clock) beats every fixed-TP/SL variant tried;
//     a runner left to die on a drained curve cannot be sold at any size and
//     jams its slot for the rest of the window, so the runner has its own
//     tight trailing exit and short clock (measured: without them 5 slots jam
//     and the bot stops trading; with them no hold exceeds ~1800 slots).
//
// Rules (exact bigint rational arithmetic; no clock, no randomness, no
// environment reads: the two grader runs agree byte for byte):
//   ENTRY (one buy per coin, early only):
//     - real SOL reserves >= 1 (so the 1%-of-real-reserve cap lets us buy
//       the full 0.012 SOL stake, clearing the 0.01 SOL round-trip floor),
//     - price up 0..+25% vs its create price (momentum confirmed, not yet
//       overextended), >= 2 trades to reach 1 SOL of real reserves,
//     - net buy flow positive, >= 3 buys from >= 2 wallets, last trade a
//       buy, creator has not sold, coin young (<= 40 trades, <= 15000 slots).
//   EXIT (whole position unless a partial fires first):
//     - partial: once at +5%, sell 70% of tokens;
//     - take-profit at +60% vs average fill cost, stop-loss at -30%,
//     - runner: after a partial, the remainder exits on a 15% giveback from
//       its post-partial peak or after 500 slots, whichever comes first;
//     - time stop: after 1500 slots (a slot is too valuable to hold a dead
//       coin; this also keeps the round-trip count high enough for the
//       20-mint guardrail on a 6-hour final window).
//   A sell refused for size is retried in halves (down to 5% of the
//   position) and then abandoned to completion/flatten, so a drained curve
//   cannot flood the action log; buys use a 5% slippage cap (never chase a
//   spike), sells use a wide cap (always get out while the coin is alive).

import type { Bot, BotState } from './vendor/makefun-bot.ts';

export interface Params {
  ladderRealSol: number[];
  ladderStakeSol: number[];
  maxTradesAtEntry: number;
  minTradesAtEntry: number;
  maxAgeSlots: number;
  minRiseBps: number;
  maxRiseBps: number;
  minBuys: number;
  minBuyers: number;
  minTradesAtReal1: number;
  minBuyersAtReal1: number;
  buySlippageBps: number;
  addMinRiseBps: number;
  partialTakeBps: number;
  partialFractionBps: number;
  runnerTrailBps: number;
  runnerMaxHoldSlots: number;
  takeProfitBps: number;
  stopLossBps: number;
  trailArmBps: number;
  trailGivebackBps: number;
  maxHoldTrades: number;
  maxHoldSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  ladderRealSol: [1],
  ladderStakeSol: [0.012],
  maxTradesAtEntry: 40,
  minTradesAtEntry: 0,
  maxAgeSlots: 15000,
  minRiseBps: 0,
  maxRiseBps: 2500,
  minBuys: 3,
  minBuyers: 2,
  minTradesAtReal1: 2,
  minBuyersAtReal1: 0,
  buySlippageBps: 500,
  addMinRiseBps: 200,
  partialTakeBps: 500,
  partialFractionBps: 7000,
  runnerTrailBps: 1500,
  runnerMaxHoldSlots: 500,
  takeProfitBps: 6000,
  stopLossBps: 3000,
  trailArmBps: 100000,
  trailGivebackBps: 2000,
  maxHoldTrades: 100000,
  maxHoldSlots: 1500,
};

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;

interface CoinTrack {
  createVq: bigint;
  createVt: bigint;
  createSlot: number;
  trades: number;
  buys: number;
  buySol: bigint;
  sellSol: bigint;
  buyers: Set<string>;
  creator: string;
  creatorSold: boolean;
  lastBuy: boolean;
  tranches: number;
  decided: boolean;
  // Snapshot when real SOL reserves first reach 1 SOL: how many trades and
  // distinct buyers it took to get there (slow, organic builds score high).
  tradesAtReal1: number | null;
  buyersAtReal1: number | null;
}

interface PosTrack {
  entryVq: bigint; // average fill cost (quote paid for the tokens held)
  entryTokens: bigint;
  entrySlot: number;
  entryTrades: number;
  peakVq: bigint;
  peakVt: bigint;
  partialTaken: boolean;
  partialSlot: number;
  runnerPeakVq: bigint;
  runnerPeakVt: bigint;
  sellFracBps: number; // fraction of tokens a full exit sells (halved when a sell is refused for size)
  sellBlockedUntil: number; // slot until which no sell is attempted (after a rejection)
  sellAbandoned: boolean; // the curve cannot absorb even a minimal sell: wait for completion/flatten
}

export interface Diag {
  buys: { mint: string; tranche: number; riseBps: string; realSol: string; trades: number; slot: number }[];
  sells: { mint: string; retBps: string; peakBps: string; ageTrades: number; reason: string; partial: boolean }[];
}

function priceRiseBps(nowVq: bigint, nowVt: bigint, baseVq: bigint, baseVt: bigint): bigint {
  return ((nowVq * baseVt - baseVq * nowVt) * BPS) / (baseVq * nowVt);
}

export function createStrategy(params: Params, diag?: Diag): Bot {
  const coins = new Map<string, CoinTrack>();
  const held = new Map<string, PosTrack>();
  const pendingBuys = new Map<string, string>(); // client_id -> mint
  const pendingSells = new Map<string, { mint: string; partial: boolean }>();

  const buyPending = (mint: string): boolean => {
    for (const m of pendingBuys.values()) if (m === mint) return true;
    return false;
  };
  const sellPending = (mint: string): boolean => {
    for (const s of pendingSells.values()) if (s.mint === mint) return true;
    return false;
  };

  return {
    onBatch(state: BotState, batch: any) {
      const orders: any[] = [];
      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();

      // --- settle fills of our own orders from previous batches ---
      for (const f of batch.fills ?? []) {
        const bm = pendingBuys.get(f.client_id);
        if (bm !== undefined) {
          pendingBuys.delete(f.client_id);
          const t = coins.get(bm);
          if (t !== undefined) {
            if (f.status === 'filled') t.tranches += 1;
            else if (f.status === 'rejected') t.decided = true;
            // 'failed': tranche not counted; the coin may retry next batch.
          }
        }
        const sm = pendingSells.get(f.client_id);
        if (sm !== undefined) {
          pendingSells.delete(f.client_id);
          const h = held.get(sm.mint);
          if (f.status === 'filled' && sm.partial) {
            if (h !== undefined) {
              h.partialTaken = true;
              h.partialSlot = f.slot;
              const c = state.curves.get(sm.mint);
              if (c !== undefined) {
                h.runnerPeakVq = c.virtual_quote_reserves;
                h.runnerPeakVt = c.virtual_token_reserves;
              }
            }
          } else if (f.status === 'rejected' && h !== undefined) {
            // A refused sell costs nothing but retrying it every batch
            // floods the log; back off, and shrink the size when the
            // curve cannot absorb the whole position at once. When even
            // a minimal slice does not fit, the curve is drained and the
            // position is unexitable: leave it for completion/flatten.
            h.sellBlockedUntil = state.slot + 1000;
            if (f.reason === 'max_order_size') {
              if (h.sellFracBps <= 500) h.sellAbandoned = true;
              else h.sellFracBps = Math.max(500, Math.floor(h.sellFracBps / 2));
            }
          }
        }
      }

      // --- fold this batch's events into per-coin tracking ---
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!coins.has(e.mint)) {
            coins.set(e.mint, {
              createVq: BigInt(e.virtual_quote_reserves),
              createVt: BigInt(e.virtual_token_reserves),
              createSlot: e.slot,
              trades: 0,
              buys: 0,
              buySol: 0n,
              sellSol: 0n,
              buyers: new Set(),
              creator: e.creator,
              creatorSold: false,
              lastBuy: false,
              tranches: 0,
              decided: false,
              tradesAtReal1: null,
              buyersAtReal1: null,
            });
          }
        } else if (e.event === 'TradeEvent') {
          let t = coins.get(e.mint);
          if (t === undefined) {
            t = {
              createVq: BigInt(e.virtual_quote_reserves),
              createVt: BigInt(e.virtual_token_reserves),
              createSlot: e.slot,
              trades: 0,
              buys: 0,
              buySol: 0n,
              sellSol: 0n,
              buyers: new Set(),
              creator: e.creator,
              creatorSold: false,
              lastBuy: false,
              tranches: 0,
              decided: false,
              tradesAtReal1: null,
              buyersAtReal1: null,
            };
            coins.set(e.mint, t);
          }
          t.trades += 1;
          if (t.tradesAtReal1 === null && BigInt(e.real_sol_reserves) >= 1_000_000_000n) {
            t.tradesAtReal1 = t.trades;
            t.buyersAtReal1 = t.buyers.size;
          }
          if (e.is_buy) {
            t.buys += 1;
            t.buySol += BigInt(e.sol_amount);
            t.buyers.add(e.user);
            t.lastBuy = true;
          } else {
            t.sellSol += BigInt(e.sol_amount);
            if (e.user === t.creator) t.creatorSold = true;
            t.lastBuy = false;
          }
        } else if (e.event === 'CompleteEvent') {
          const t = coins.get(e.mint);
          if (t !== undefined) t.decided = true;
        }
      }

      // --- sync held positions with the account (authoritative) ---
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = {
            entryVq: pos.cost_lamports,
            entryTokens: pos.token_amount,
            entrySlot: state.slot,
            entryTrades: curve.trades,
            peakVq: curve.virtual_quote_reserves,
            peakVt: curve.virtual_token_reserves,
            partialTaken: false,
            partialSlot: -1,
            runnerPeakVq: 0n,
            runnerPeakVt: 1n,
            sellFracBps: 10_000,
            sellBlockedUntil: -1,
            sellAbandoned: false,
          };
          held.set(mint, h);
        } else {
          // Average cost moves with fills (sells scale it proportionally,
          // so the ratio is invariant under sells and exact after buys).
          h.entryVq = pos.cost_lamports;
          h.entryTokens = pos.token_amount;
          if (curve.virtual_quote_reserves * h.peakVt > h.peakVq * curve.virtual_token_reserves) {
            h.peakVq = curve.virtual_quote_reserves;
            h.peakVt = curve.virtual_token_reserves;
          }
          if (h.partialTaken && curve.virtual_quote_reserves * h.runnerPeakVt > h.runnerPeakVq * curve.virtual_token_reserves) {
            h.runnerPeakVq = curve.virtual_quote_reserves;
            h.runnerPeakVt = curve.virtual_token_reserves;
          }
        }
      }

      // --- exits: partial first, then whole-position triggers ---
      for (const [mint, h] of held) {
        if (sellPending(mint)) continue;
        if (h.sellAbandoned) continue;
        if (state.slot < h.sellBlockedUntil) continue;
        const curve = state.curves.get(mint);
        const pos = state.positions.get(mint);
        if (curve === undefined || pos === undefined || pos.token_amount === 0n) continue;
        if (curve.complete) continue; // harness force-closes completed curves
        const curVq = curve.virtual_quote_reserves;
        const curVt = curve.virtual_token_reserves;
        const retBps = ((curVq * h.entryTokens - h.entryVq * curVt) * BPS) / (h.entryVq * curVt);
        const peakBps = ((h.peakVq * h.entryTokens - h.entryVq * h.peakVt) * BPS) / (h.entryVq * h.peakVt);
        const ageSlots = state.slot - h.entrySlot;
        const ageTrades = curve.trades - h.entryTrades;
        let reason = '';
        let partial = false;
        if (!h.partialTaken && params.partialTakeBps > 0 && retBps >= BigInt(params.partialTakeBps) && pos.token_amount > 1000n) {
          reason = 'partial';
          partial = true;
        } else if (retBps >= BigInt(params.takeProfitBps)) reason = 'tp';
        else if (retBps <= -BigInt(params.stopLossBps)) reason = 'sl';
        else if (peakBps >= BigInt(params.trailArmBps) && peakBps - retBps >= BigInt(params.trailGivebackBps)) reason = 'trail';
        else if (ageTrades >= params.maxHoldTrades) reason = 'time-trades';
        else if (ageSlots >= params.maxHoldSlots) reason = 'time-slots';
        else if (h.partialTaken) {
          // The runner (remainder after a partial) must not jam its slot:
          // exit it on the first pullback from its post-partial peak, or
          // when its own short clock runs out, while the coin is alive.
          const runnerPeakBps = ((h.runnerPeakVq * h.entryTokens - h.entryVq * h.runnerPeakVt) * BPS) / (h.entryVq * h.runnerPeakVt);
          if (runnerPeakBps - retBps >= BigInt(params.runnerTrailBps)) reason = 'runner-trail';
          else if (state.slot - h.partialSlot >= params.runnerMaxHoldSlots) reason = 'runner-time';
        }
        if (reason === '') continue;
        if (orders.length >= caps.max_orders_per_batch) break;
        const tokens = partial
          ? (pos.token_amount * BigInt(params.partialFractionBps)) / BPS
          : (pos.token_amount * BigInt(h.sellFracBps)) / BPS;
        if (tokens === 0n) continue;
        const id = state.clientId();
        orders.push({ side: 'sell', client_id: id, mint, token_amount: tokens, max_slippage_bps: 10_000 });
        pendingSells.set(id, { mint, partial });
        diag?.sells.push({ mint, retBps: retBps.toString(), peakBps: peakBps.toString(), ageTrades, reason, partial });
      }

      // --- entries: next ladder tranche for coins in this batch + held coins ---
      let newSlots = 0;
      const tryBuy = (mint: string, t: CoinTrack): void => {
        if (orders.length >= caps.max_orders_per_batch) return;
        if (t.decided || t.tranches >= params.ladderRealSol.length) return;
        if (buyPending(mint)) return;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          t.decided = true;
          return;
        }
        if (t.trades > params.maxTradesAtEntry) {
          t.decided = true;
          return;
        }
        if (t.trades < params.minTradesAtEntry) return;
        if (state.slot - t.createSlot > params.maxAgeSlots) {
          t.decided = true;
          return;
        }
        const k = t.tranches;
        const minReal = BigInt(Math.round(params.ladderRealSol[k]! * 1e9));
        if (curve.real_quote_reserves < minReal) return;
        const cap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.round(params.ladderStakeSol[k]! * 1e9));
        const amount = cap < stake ? cap : stake;
        if (amount < 1_000_000n) return; // 0.001 SOL: below this the tx fee eats the trade
        const rise = priceRiseBps(curve.virtual_quote_reserves, curve.virtual_token_reserves, t.createVq, t.createVt);
        if (rise < BigInt(params.minRiseBps) || rise > BigInt(params.maxRiseBps)) return;
        if (!t.lastBuy) return;
        if (t.buys < params.minBuys || t.buyers.size < params.minBuyers) return;
        if (params.minTradesAtReal1 > 0 && (t.tradesAtReal1 === null || t.tradesAtReal1 < params.minTradesAtReal1)) return;
        if (params.minBuyersAtReal1 > 0 && (t.buyersAtReal1 === null || t.buyersAtReal1 < params.minBuyersAtReal1)) return;
        if (t.buySol <= t.sellSol) return;
        if (t.creatorSold) return;
        if (k > 0) {
          // Scale in only while the coin is above our average fill cost.
          const h = held.get(mint);
          if (h === undefined) return; // previous tranche has not landed yet
          const vsCost = priceRiseBps(curve.virtual_quote_reserves, curve.virtual_token_reserves, h.entryVq, h.entryTokens);
          if (vsCost < BigInt(params.addMinRiseBps)) return;
        } else {
          // First tranche takes a position slot (count buys already
          // decided in this batch: the state does not see them yet).
          if (state.committedPositionCount() + newSlots >= caps.max_open_positions) return;
        }
        if (state.freeCashLamports() < amount + txFee) return;
        const id = state.clientId();
        orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: params.buySlippageBps });
        pendingBuys.set(id, mint);
        if (k === 0) newSlots += 1;
        diag?.buys.push({ mint, tranche: k, riseBps: rise.toString(), realSol: (Number(curve.real_quote_reserves) / 1e9).toFixed(2), trades: t.trades, slot: state.slot });
      };

      // New coins come from this batch's events; scale-ins for held coins
      // are considered every batch (their price moves even without events
      // in the batch, via marks).
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (seen.has(e.mint)) continue;
        seen.add(e.mint);
        const t = coins.get(e.mint);
        if (t !== undefined) tryBuy(e.mint, t);
      }
      for (const mint of held.keys()) {
        if (seen.has(mint)) continue;
        const t = coins.get(mint);
        if (t !== undefined && t.tranches > 0 && t.tranches < params.ladderRealSol.length) tryBuy(mint, t);
      }
      return orders;
    },
  };
}
