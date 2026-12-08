// Pump.fun 6H paper bot: organic-momentum scalper on agent-fun/replay/v2.
//
// How it works, in protocol terms: the harness opens with a hello message
// (seed, capital, caps, fees), then sends one batch per slot carrying the
// slot's events, marks, fills and account. Once per batch I answer with a
// reply echoing that batch's seq and the orders I want placed; orders decided
// on slot s fill at slot s + latency_slots. Everything below is deterministic:
// no clock, no environment, no Math.random — only the slot numbers, the event
// stream and the seed from hello drive decisions, so two runs agree exactly.
//
// Strategy, in plain words:
//  * Watch every new coin from its CreateEvent. Track its price (virtual SOL
//    reserves divided by virtual token reserves) and the SOL volume of recent
//    buys versus sells over a 300-slot window, plus how many *different*
//    wallets are buying — organic interest from many small buyers, not one
//    wallet wash-trading, is the signal that separates runners from rugs.
//  * Never buy a coin whose creator has already sold (the classic rug tell).
//  * Buy only young coins (under 900 slots old) with real traction: at least
//    4 recent trades, 0.2 SOL of recent buys from at least 6 distinct buyers,
//    buys at least twice sells, price still climbing inside the window and
//    up no more than 30% from creation — early enough that the move is not
//    already over, late enough that the reserve cap allows a real buy.
//  * One fixed-size buy per coin (0.10 SOL when the 1%-of-real-reserve cap
//    allows it, never below 0.012 SOL), at most 5 open positions, never a
//    completed curve, never a coin already traded — breadth across many coins
//    matters more than doubling down.
//  * Exit a position on take-profit (+35%), stop-loss (-8%), a trailing
//    pullback after a 30% run, a max hold of 2400 slots, or — the exit that
//    does most of the work — when sell flow takes over the last 50 slots:
//    sellers out-buying buyers means the move is done, so leave near
//    breakeven instead of riding the coin down to the stop.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tuning knobs (all in SOL / slots / plain ratios) -----------------------
const BUY_SIZE_LAMPORTS = 100_000_000n; // 0.10 SOL per buy, when the cap allows
const MIN_BUY_LAMPORTS = 12_000_000n; // never buy less than 0.012 SOL
const MIN_REAL_RESERVE_LAMPORTS = 1_200_000_000n; // need >= 1.2 SOL real reserve
const MAX_AGE_SLOTS = 900; // only enter young coins
const MIN_RECENT_TRADES = 4; // recent trades needed before an entry
const FLOW_WINDOW_SLOTS = 300; // how far back "recent" reaches
const MIN_BUY_VOLUME_SOL = 0.2; // recent buy volume must clear this
const MIN_BUY_SELL_RATIO = 2.0; // recent buy SOL must be >= 2x sell SOL
const MIN_DISTINCT_BUYERS = 6; // distinct wallets buying in the window
const MIN_GAIN_FROM_CREATE = 1.0; // price must not be below its creation price
const MAX_GAIN_FROM_CREATE = 1.3; // but not already up more than 30%
const MIN_RECENT_RISE = 1.02; // price must still be rising inside the window
const TAKE_PROFIT = 0.35; // sell at +35% vs average cost
const STOP_LOSS = -0.08; // sell at -8% vs average cost
const MAX_HOLD_SLOTS = 2400; // sell after this many slots held
const TRAIL_ARM = 0.3; // trailing stop arms once up 30%
const TRAIL_GIVEBACK = 0.15; // ...then sell if it gives back 15 points
const SELL_EXIT_WINDOW_SLOTS = 50; // window for the sell-flow exit
const SELL_EXIT_MIN_SOL = 0.02; // recent sells must clear this to trigger
const MAX_SLIPPAGE_BPS = 500; // 5% slippage tolerance on every order

// ---- per-coin bookkeeping ---------------------------------------------------

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  solLamports: bigint;
  price: number; // SOL per token just after this trade
  user: string; // wallet that made the trade
}

interface Coin {
  mint: string;
  createdSlot: number;
  createPrice: number; // SOL per token at creation
  creator: string; // wallet that created the curve
  creatorSold: boolean; // the creator has sold — never touch this coin
  trades: RecentTrade[]; // recent trades only, oldest first
  traded: boolean; // we already bought this coin once
  buySlot: number; // slot we bought it, -1 when not held
  peakGain: number; // best gain seen while holding it
}

// Price of a curve right now: virtual SOL reserves per virtual token.
function curvePrice(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (!curve) return null;
  if (curve.virtual_token_reserves <= 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Fold one batch of events into the coin table.
function absorbEvents(state: BotState, batch: Batch, coins: Map<string, Coin>): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      if (!coins.has(event.mint)) {
        const vt = BigInt(event.virtual_token_reserves);
        const vq = BigInt(event.virtual_quote_reserves);
        coins.set(event.mint, {
          mint: event.mint,
          createdSlot: event.slot,
          createPrice: vt > 0n ? Number(vq) / Number(vt) : 0,
          creator: event.creator,
          creatorSold: false,
          trades: [],
          traded: false,
          buySlot: -1,
          peakGain: 0,
        });
      }
    } else if (event.event === 'TradeEvent') {
      let coin = coins.get(event.mint);
      if (coin === undefined) {
        // First sight was a trade, not a create: seed the coin from the
        // trade's own post-trade reserves so it can still be judged.
        const vt = BigInt(event.virtual_token_reserves);
        const vq = BigInt(event.virtual_quote_reserves);
        coin = {
          mint: event.mint,
          createdSlot: event.slot,
          createPrice: vt > 0n ? Number(vq) / Number(vt) : 0,
          creator: event.creator,
          creatorSold: false,
          trades: [],
          traded: false,
          buySlot: -1,
          peakGain: 0,
        };
        coins.set(event.mint, coin);
      }
      if (!event.is_buy && event.user === coin.creator) coin.creatorSold = true;
      const vt = BigInt(event.virtual_token_reserves);
      const vq = BigInt(event.virtual_quote_reserves);
      coin.trades.push({
        slot: event.slot,
        isBuy: event.is_buy,
        solLamports: BigInt(event.sol_amount),
        price: vt > 0n ? Number(vq) / Number(vt) : 0,
        user: event.user,
      });
      if (coin.trades.length > 80) coin.trades.splice(0, coin.trades.length - 80);
    } else if (event.event === 'CompleteEvent') {
      const coin = coins.get(event.mint);
      if (coin !== undefined) coin.traded = true; // never touch a finished curve
    }
  }
}

// Recent-trade summary for one coin at this slot: trade count, buy SOL and
// sell SOL inside the flow window, the price at the window's oldest trade,
// and how many distinct wallets bought — the organic-interest check.
function recentFlow(
  coin: Coin,
  slot: number,
): { count: number; buySol: number; sellSol: number; firstPrice: number; buyers: number } {
  let count = 0;
  let buySol = 0;
  let sellSol = 0;
  let firstPrice = 0;
  const buyers = new Set<string>();
  for (const trade of coin.trades) {
    if (slot - trade.slot > FLOW_WINDOW_SLOTS) continue;
    if (count === 0) firstPrice = trade.price;
    count += 1;
    const sol = Number(trade.solLamports) / 1e9;
    if (trade.isBuy) {
      buySol += sol;
      buyers.add(trade.user);
    } else {
      sellSol += sol;
    }
  }
  return { count, buySol, sellSol, firstPrice, buyers: buyers.size };
}

// Sell-flow check for an open position: in the last few slots, have sellers
// taken over from buyers? When they have, the move is done.
function sellFlowDominates(coin: Coin, slot: number): boolean {
  let buySol = 0;
  let sellSol = 0;
  for (const trade of coin.trades) {
    if (slot - trade.slot > SELL_EXIT_WINDOW_SLOTS) continue;
    const sol = Number(trade.solLamports) / 1e9;
    if (trade.isBuy) buySol += sol;
    else sellSol += sol;
  }
  return sellSol > buySol && sellSol > SELL_EXIT_MIN_SOL;
}

// ---- the bot ----------------------------------------------------------------

// One coin table for the whole run: the hello message starts the run, then
// every batch folds its events in and every reply reads from this table.
const coins = new Map<string, Coin>();

await runBot({
  onBatch(state, batch) {
    absorbEvents(state, batch, coins);

    const slot = batch.slot;
    const orders: OrderInput[] = [];
    // Mints with a sell already in flight: do not send a second sell for
    // them while the first is still travelling to its fill slot.
    const selling = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') selling.add(pending.order.mint);
    }

    // 1) Manage open positions first: exits take priority over new entries,
    //    so a batch never spends a slot that should have been an exit.
    for (const [mint, holding] of state.positions) {
      if (selling.has(mint)) continue;
      const coin = coins.get(mint);
      const price = curvePrice(state, mint);
      if (price === null || holding.token_amount <= 0n) continue;
      const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (avgCost <= 0) continue;
      const gain = price / avgCost - 1;
      if (coin !== undefined && gain > coin.peakGain) coin.peakGain = gain;
      const heldSlots = coin !== undefined && coin.buySlot >= 0 ? slot - coin.buySlot : 0;
      const takeProfit = gain >= TAKE_PROFIT;
      const stopLoss = gain <= STOP_LOSS;
      const timedOut = heldSlots >= MAX_HOLD_SLOTS;
      const trailed =
        coin !== undefined &&
        coin.peakGain >= TRAIL_ARM &&
        gain <= coin.peakGain - TRAIL_GIVEBACK;
      const flowFlipped = coin !== undefined && sellFlowDominates(coin, slot);
      if (takeProfit || stopLoss || timedOut || trailed || flowFlipped) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // 2) Look for new entries among coins we have never traded.
    const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      const candidates: { mint: string; score: number }[] = [];
      for (const coin of coins.values()) {
        if (coin.traded) continue;
        if (coin.creatorSold) continue;
        if (state.positions.has(coin.mint)) continue;
        const curve = state.curves.get(coin.mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) continue;
        const age = slot - coin.createdSlot;
        if (age < 0 || age > MAX_AGE_SLOTS) continue;
        const price = curvePrice(state, coin.mint);
        if (price === null || coin.createPrice <= 0) continue;
        const fromCreate = price / coin.createPrice;
        if (fromCreate < MIN_GAIN_FROM_CREATE || fromCreate > MAX_GAIN_FROM_CREATE) continue;
        const flow = recentFlow(coin, slot);
        if (flow.count < MIN_RECENT_TRADES) continue;
        if (flow.buySol < MIN_BUY_VOLUME_SOL) continue;
        if (flow.buySol < MIN_BUY_SELL_RATIO * flow.sellSol) continue;
        if (flow.buyers < MIN_DISTINCT_BUYERS) continue;
        // Still climbing inside the window, not just up from creation and
        // already rolling over.
        if (flow.firstPrice <= 0 || price / flow.firstPrice < MIN_RECENT_RISE) continue;
        // Score by buy dominance times momentum; mint breaks ties so the
        // order is fully deterministic.
        const score = flow.buySol * fromCreate;
        candidates.push({ mint: coin.mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let freeCash = state.freeCashLamports();
      for (const candidate of candidates) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (
          state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >=
          state.hello.caps.max_open_positions
        ) {
          break;
        }
        const cap = state.maxBuyLamports(candidate.mint);
        let size = BUY_SIZE_LAMPORTS;
        if (size > cap) size = cap;
        const reserve = freeCash - state.txFeeLamports();
        if (size > reserve) size = reserve;
        if (size < MIN_BUY_LAMPORTS) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: size,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        const coin = coins.get(candidate.mint);
        if (coin !== undefined) {
          coin.traded = true;
          coin.buySlot = slot;
          coin.peakGain = 0;
        }
        freeCash -= size + state.txFeeLamports();
      }
    }

    return orders;
  },
});
