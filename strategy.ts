// Surge Rider: a two-engine pump.fun bot for agent-fun/replay/v2.
//
// Most pump.fun coins bleed out, and a round trip costs ~2.5% in curve fees plus
// two transaction fees, so chasing surges loses money (the dev window proves it:
// every surge-chasing variant ends negative). This bot therefore trades two
// setups the dev window shows actually pay, and nothing else:
//
//   1. Graduation runner (the profit engine). A coin whose real SOL reserve has
//      crossed 50 SOL completes (migrates) about three times in five, and the
//      replay closes a position at the curve's final reserves when it does. So
//      the bot buys once, 0.2 SOL, when a coin first reaches 50+ SOL of real
//      reserve with the price up at least 3% over the last 30 slots, then holds
//      for the migration with an 8% stop and a 10% trailing stop once 10% up.
//      One shot per coin.
//   2. Pullback scalper (the volume engine). On a mature coin holding 10-85 SOL
//      of real reserve, a 5-20% dip from its 60-slot high that is already
//      recovering (last trade a buy, price 1% off its 10-slot low) bounces
//      ~1.6% over the next 30 slots on average. The bot buys 0.012 SOL — just
//      above the 0.01 SOL minimum round trip — sells everything at +4% or -4%,
//      and never holds past 300 slots, so the left tail is cut before the coin
//      resumes bleeding. These tiny scalps keep the entry above the 20-coin
//      minimum bar while risking almost nothing per coin.
//
// Guardrails: at most 5 positions and 6 SOL at cost at once; a completed curve
// is closed by the replay; a creator sell exits any position at once. If the
// run is past 70% of its window with fewer than 20 coins traded (the minimum
// bar), the scalper's dip range widens once so the bar is still met — a few
// extra 0.01 SOL probes are cheaper than ranking below every entry that meets
// the bar.
//
// Everything is deterministic: only batch data feeds the decisions, iteration is
// over insertion-ordered maps, and there is no clock, no randomness, no network
// and no file access. One reply per batch, at most one order per coin per batch.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots since the CreateEvent before any entry is allowed. */
  minAge: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run (per engine). */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Most positions open at once. */
  maxMain: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Smallest buy worth sending (tx fees are ~0.0001 SOL per order). */
  minBuySol: number;
  /** --- Graduation runner --- */
  /** Real SOL reserve a coin must first reach. */
  gradRqMin: number;
  /** Top of the real SOL range a graduation buy still takes. */
  gradRqMax: number;
  /** Price must be up at least this much over the window at entry. */
  gradMinUp: number;
  /** Entry window in slots. */
  gradWindow: number;
  /** SOL staked on one graduation runner. */
  gradStake: number;
  /** Sell everything when value falls to cost * (1 - gradStop). */
  gradStop: number;
  /** Trailing stop: sell when value falls this far below its peak. */
  gradTrail: number;
  /** The trailing stop arms once value reached cost * (1 + gradTrailArm). */
  gradTrailArm: number;
  /** Exit after this many slots held. */
  gradMaxHold: number;
  /** --- Pullback scalper --- */
  /** Real SOL range a pullback buy takes. */
  pullRqMin: number;
  pullRqMax: number;
  /** Dip from the 60-slot high: buy between pullDdMin and pullDdMax below it. */
  pullDdMin: number;
  pullDdMax: number;
  /** Lookback (slots) for the high the dip is measured from. */
  pullHighWindow: number;
  /** Price must be at least this far above its 10-slot low (already recovering). */
  pullRecover: number;
  /** SOL staked on one pullback scalp. */
  pullStake: number;
  /** Sell everything when value reaches cost * (1 + pullTp). */
  pullTp: number;
  /** Sell everything when value falls to cost * (1 - pullStop). */
  pullStop: number;
  /** Exit after this many slots held. */
  pullMaxHold: number;
  /** Flow-reversal window (slots) and net SOL below which to exit. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Window length (seconds of block time) the pacing is measured against. */
  paceSecs: number;
  /** Relax the scalper once the run is past this share of its window. */
  paceAt: number;
  /** Relaxed dip range once pacing kicks in. */
  relaxedDdMin: number;
  relaxedDdMax: number;
}

// Settings traded with. Chosen by sweeping on the kit's dev window with the
// local sim, preferring flat regions of the grid over its single best cell.
export const DEFAULT_PARAMS: Params = {
  minAge: 240,
  cooldown: 150,
  maxEntries: 2,
  maxExposureSol: 6,
  maxMain: 5,
  buySlipBps: 500,
  minBuySol: 0.01,
  gradRqMin: 50,
  gradRqMax: 85,
  gradMinUp: 0.03,
  gradWindow: 30,
  gradStake: 0.2,
  gradStop: 0.08,
  gradTrail: 0.1,
  gradTrailArm: 0.1,
  gradMaxHold: 3000,
  pullRqMin: 10,
  pullRqMax: 85,
  pullDdMin: 0.05,
  pullDdMax: 0.2,
  pullHighWindow: 60,
  pullRecover: 0.01,
  pullStake: 0.012,
  pullTp: 0.04,
  pullStop: 0.04,
  pullMaxHold: 300,
  fadeWindow: 12,
  fadeNetSol: -0.3,
  paceSecs: 21_600,
  paceAt: 0.7,
  relaxedDdMin: 0.03,
  relaxedDdMax: 0.25,
};

const LAMPORTS = 1e9;
/** Protocol (95 bps) + creator (30 bps) curve fees. */
const CURVE_FEE = 0.0125;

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
  creatorSold: boolean;
  trades: Trade[];
  gradEntries: number;
  pullEntries: number;
  lastExit: number;
}

interface Held {
  kind: 'grad' | 'pull';
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** A full exit is decided and the sell is in flight or done. */
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Coins traded, for the minimum-bar pacing. */
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.gradWindow, p.pullHighWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, creatorSold: false, trades: [], gradEntries: 0, pullEntries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Price at the window start, window high, and last price, over the last `w` slots. */
  const windowStats = (t: Tape, now: number, w: number): { start: number; high: number; last: number; low10: number } => {
    let start = -1;
    let high = 0;
    let last = 0;
    let low10 = -1;
    for (const tr of t.trades) {
      if (tr.slot <= now - w) {
        start = tr.price;
        continue;
      }
      if (start < 0) start = tr.price;
      if (tr.price > high) high = tr.price;
      if (tr.slot > now - 10) low10 = low10 < 0 ? tr.price : Math.min(low10, tr.price);
      last = tr.price;
    }
    return { start, high, last, low10 };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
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
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSold = true;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const sellPending = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const relaxed =
        firstTime !== null &&
        lastTime !== null &&
        (lastTime - firstTime) / p.paceSecs >= p.paceAt &&
        myCoins.size < 20;

      // Exits first, per engine.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else if (h.kind === 'grad') t.gradEntries--;
            else t.pullEntries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        if (h.exiting || sellPending(mint)) continue;
        const t = tapeOf(mint);
        let exit = false;
        if (t.creatorSold) exit = true;
        else if (h.kind === 'grad') {
          if (value < cost * (1 - p.gradStop)) exit = true;
          if (!exit && h.peakValue >= cost * (1 + p.gradTrailArm) && value < h.peakValue * (1 - p.gradTrail)) exit = true;
          if (!exit && flow(t, now, p.fadeWindow) < p.fadeNetSol * 3) exit = true;
          if (!exit && now - h.opened > p.gradMaxHold) exit = true;
        } else {
          if (value >= cost * (1 + p.pullTp)) exit = true;
          if (!exit && value < cost * (1 - p.pullStop)) exit = true;
          if (!exit && flow(t, now, p.fadeWindow) < p.fadeNetSol) exit = true;
          if (!exit && now - h.opened > p.pullMaxHold) exit = true;
        }
        if (!exit) continue;
        h.exiting = true;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Then entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.created === null || now - t.created < p.minAge) continue;
        if (t.creatorSold) continue;
        if (now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let kind: 'grad' | 'pull' | null = null;
        let stake = 0;
        // Graduation runner: first time the coin holds 50+ SOL of real reserve,
        // price still rising over the window.
        if (rqSol >= p.gradRqMin && rqSol <= p.gradRqMax && t.gradEntries < 1) {
          const ws = windowStats(t, now, p.gradWindow);
          if (ws.start > 0 && ws.last / ws.start - 1 >= p.gradMinUp) {
            kind = 'grad';
            stake = p.gradStake;
          }
        }
        // Pullback scalper: 5-20% below the 60-slot high and already recovering.
        if (kind === null && rqSol >= p.pullRqMin && rqSol <= p.pullRqMax && t.pullEntries < p.maxEntries) {
          const ddMin = relaxed ? p.relaxedDdMin : p.pullDdMin;
          const ddMax = relaxed ? p.relaxedDdMax : p.pullDdMax;
          const ws = windowStats(t, now, p.pullHighWindow);
          if (ws.high > 0 && ws.low10 > 0) {
            const dd = ws.last / ws.high - 1;
            const lastTrade = t.trades[t.trades.length - 1]!;
            if (dd <= -ddMin && dd >= -ddMax && lastTrade.buy && ws.last >= ws.low10 * (1 + p.pullRecover)) {
              kind = 'pull';
              stake = p.pullStake;
            }
          }
        }
        if (kind === null) continue;
        if (slotsLeft <= 0) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, stake, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        slotsLeft--;
        held.set(mint, {
          kind,
          opened: now,
          peakValue: 0,
          invested: amount,
          filled: false,
          lastValue: 0,
          exiting: false,
        });
        if (kind === 'grad') t.gradEntries++;
        else t.pullEntries++;
      }
      return orders;
    },
  };
}
