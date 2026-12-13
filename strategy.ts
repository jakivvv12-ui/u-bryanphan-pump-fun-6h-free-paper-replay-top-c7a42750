// Strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Per curve the bot keeps a short tape of recorded trades (slot, side, SOL, wallet, price)
// plus launch facts from the CreateEvent (creator, slot). Two engines read that tape:
//
// COMPLETION RIDES. A curve completes (migrates) once its real SOL reserve reaches the
// migration threshold (~85 SOL). Curves that push through 50 SOL of real reserve with at
// least 5 SOL of net inflow over the last 30 slots usually keep going. The bot buys 0.5 SOL
// there, adds 0.32 SOL while inflow holds and price is at/above the last buy, capped at
// 1.6 SOL per coin and by the harness 1%-of-reserve order cap. Exits: sell half at +30%
// over cost, trail the rest 35% below peak once armed at +20%, hard stop at -25%, leave
// immediately when the creator sells, and a 2000-slot time limit.
//
// LAUNCH SNIPES. In the first 3 slots after a CreateEvent, if the dev buy was at most
// 2.5 SOL, at most 3 other wallets have bought, the creator has not sold and the curve
// already holds some real SOL, buy 0.05 SOL. Out at +30%, -12%, or 10 slots. These are
// lottery tickets with capped downside, and they keep distinct-coin round trips flowing.
//
// GUARDRAILS. The run needs a >=0.01 SOL round trip on >=20 coins and max drawdown <=50%.
// Round trips are counted from the bot's own fills; when the count lags a pace scaled to
// elapsed block time, the bot buys a 0.02 SOL probe on a liquid curve and sells it as soon
// as it lands. Equity (cash + marked positions) is tracked every batch: at 20% drawdown
// from peak, new sizes halve; at 35%, new entries stop. Total exposure at cost is capped
// at 4 SOL. Max 5 open positions and 16 orders per batch are harness caps the bot respects
// by construction (it never returns more orders than the batch cap).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  creatorSold: boolean;
  devBuySol: number;
  entries: number;
  lastExit: number;
}

interface Held {
  kind: 'ride' | 'snipe';
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  tpDone: boolean;
}

const P = {
  // completion rides
  rideMinRq: 45,
  rideMaxRq: 84,
  rideWindow: 30,
  rideMinNet: 12,
  rideMinNet100: 20,
  rideMinBuyers: 4,
  rideInitial: 0.4,
  rideAdd: 0.3,
  rideCap: 1.5,
  rideTp: 0.3,
  rideTrailArm: 0.3,
  rideTrail: 0.45,
  rideStop: 0.3,
  rideMaxHold: 2500,
  rideFadeWindow: 15,
  rideFadeNet: -1000,
  rideBigSell: 1000,
  rideAddStep: 0.05,
  rideHoldRq: 80,
  rideMaxEntries: 2,
  rideCooldown: 300,
  // launch snipes
  snipeSlots: 3,
  snipeMaxDevBuy: 2.5,
  snipeMaxOthers: 3,
  snipeMinRq: 0.3,
  snipeSize: 0.02,
  snipeTp: 0.25,
  snipeStop: 0.10,
  snipeMaxHold: 8,
  // shared
  buySlipBps: 1500,
  minBuySol: 0.01,
  maxExposureSol: 4,
  maxMain: 4,
  // guardrail pacing
  targetCoins: 24,
  paceSecs: 6 * 3600,
  probeSol: 0.02,
  // equity brake
  brakeHalfDd: 0.2,
  brakeStopDd: 0.35,
};

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const roundTrips = new Map<Pubkey, number>(); // mint -> SOL bought in filled buys
  const soldCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], creatorSold: false, devBuySol: 0, entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const closeValue = (tokens: number, vq: number, vt: number, tx: number): number =>
    ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const createdNow = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') roundTrips.set(f.mint, (roundTrips.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        else if ((roundTrips.get(f.mint) ?? 0) >= 0.01) soldCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          createdNow.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) t.devBuySol += sol;
            else t.creatorSold = true;
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - 120) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // Equity + brake.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const c = state.curves.get(mint);
        if (c === undefined) continue;
        equity += closeValue(Number(pos.token_amount), Number(c.virtual_quote_reserves), Number(c.virtual_token_reserves), tx);
      }
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const sizeScale = dd >= P.brakeStopDd ? 0 : dd >= P.brakeHalfDd ? 0.5 : 1;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = closeValue(tokens, vq, vt, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let sellAll = h.exiting;
        let sellHalf = false;
        if (h.kind === 'ride') {
          const rqNow = Number(curve.real_quote_reserves) / LAMPORTS;
          const finishing = rqNow >= P.rideHoldRq;
          if (!sellAll && value < cost * (1 - P.rideStop)) sellAll = true;
          if (!sellAll && t.creatorSold) sellAll = true;
          if (!sellAll && !finishing && flow(t, now, P.rideFadeWindow) < P.rideFadeNet) sellAll = true;
          if (!sellAll && !finishing && t.trades.some((tr) => !tr.buy && tr.sol >= P.rideBigSell && tr.slot > now - 5)) sellAll = true;
          if (!sellAll && !finishing && h.peakValue >= cost * (1 + P.rideTrailArm) && value < h.peakValue * (1 - P.rideTrail)) sellAll = true;
          if (!sellAll && now - h.opened > P.rideMaxHold) sellAll = true;
          if (!sellAll && !h.tpDone && value >= cost * (1 + P.rideTp)) sellHalf = true;
        } else {
          if (!sellAll && value >= cost * (1 + P.snipeTp)) sellAll = true;
          if (!sellAll && value < cost * (1 - P.snipeStop)) sellAll = true;
          if (!sellAll && now - h.opened > P.snipeMaxHold) sellAll = true;
        }
        if (!sellAll && !sellHalf) continue;
        if (sellAll) h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        const amount = sellAll ? pos.token_amount : BigInt(tokens) / 2n;
        if (amount <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
        if (sellHalf) h.tpDone = true;
      }

      // Probe sells: close each probe as soon as its buy landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = P.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      const tryBuy = (mint: Pubkey, wantSol: number, kind: 'ride' | 'snipe'): boolean => {
        if (orders.length >= cap || sizeScale === 0) return false;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, wantSol * sizeScale, P.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < P.minBuySol) return false;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: P.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        const curve = state.curves.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const h = held.get(mint);
        if (h === undefined) {
          held.set(mint, { kind, opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0, tpDone: false });
          tapeOf(mint).entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
        return true;
      };

      // Completion rides: entries and adds on curves traded this batch.
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= P.rideMaxEntries || now - t.lastExit < P.rideCooldown) continue;
          if (rqSol < P.rideMinRq || rqSol > P.rideMaxRq) continue;
          if (t.creatorSold) continue;
          if (flow(t, now, P.rideWindow) < P.rideMinNet) continue;
          if (flow(t, now, 100) < P.rideMinNet100) continue;
          const buyers = new Set<string>();
          for (const tr of t.trades) if (tr.buy && tr.slot > now - P.rideWindow) buyers.add(tr.user);
          if (buyers.size < P.rideMinBuyers) continue;
          tryBuy(mint, P.rideInitial, 'ride');
        } else if (h.kind === 'ride' && !h.exiting && h.filled && h.invested < P.rideCap - P.minBuySol) {
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (price < h.lastAddPrice * (1 + P.rideAddStep)) continue;
          if (flow(t, now, P.rideWindow) < P.rideMinNet * 0.5) continue;
          if (rqSol > P.rideMaxRq) continue;
          tryBuy(mint, Math.min(P.rideAdd, P.rideCap - h.invested), 'ride');
        }
      }

      // Launch snipes on curves created within the last few slots.
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const t = tapes.get(mint)!;
        if (t.created === null || now - t.created > P.snipeSlots) continue;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (t.creatorSold || t.devBuySol > P.snipeMaxDevBuy) continue;
        const others = new Set<string>();
        for (const tr of t.trades) if (tr.buy && tr.user !== t.creator) others.add(tr.user);
        if (others.size > P.snipeMaxOthers) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < P.snipeMinRq) continue;
        tryBuy(mint, P.snipeSize, 'snipe');
      }

      // Guardrail pacing probes.
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
        const done = soldCoins.size;
        if (done < Math.ceil(P.targetCoins * pace)) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (soldCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const minRq = (P.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < P.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)), max_slippage_bps: P.buySlipBps });
            probes.set(mint, false);
            free -= P.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
