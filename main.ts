// Apex-Ultra V8 V17 — BTC scalp race bot (btc-race-4h-20261129-1500)
// 5-Layer: L1 anti-chop, L2 trend + pure-LP, L3 scale-in, L4 stop/trailing/staged exit, L5 quota engine.
// Long only, CBBTC/USDC, 1-minute bars. Deterministic: no clock, no env, no random; client ids from a counter.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const BUY_SLIP = 12;
const SELL_SLIP = 100;
const CHUNK = 100_000_000n; // $100 in quote units
const PROBE_USD = 124_500_000n; // $124.50
const TRIM_USD = 130_000_000n; // $130
const REBUY_USD = 127_000_000n; // $127
const FULL_USD = 1_000_000_000n; // $1,000
const HOLD_FLOOR = 300_000_000n; // $300

// V17 params
const RANGE_MIN_BPS = 58;
const ER_MIN = 0.33;
const EMA_FAST = 20;
const EMA_SLOW = 48;
const ROC_MIN_BPS = 52;
const PUREL_MIN_BPS = 10;
const PUREL_WIN = 22;
const ANTI_CHASE_BPS = 80;
const STOP_BPS = 76;
const TRAIL_ARM_BPS = 30;
const TRAIL_GIVE_BPS = 112;
const QUOTA_START_BAR = 200;
const SMALL_EXIT_BAR = 220;
const LAST_BAR = 1439;
const ENTRY_LAST_BAR = 1430;
const PROBE_LAST_BAR = 1437;

// ---- bar history (closes, highs, lows, close depths) ----
const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
const depths: number[] = [];

interface Ema { span: number; warm: number[]; value: number | null }
function emaStep(e: Ema, close: number): void {
  if (e.value !== null) { e.value += (2 / (e.span + 1)) * (close - e.value); return; }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}
const emaFast: Ema = { span: EMA_FAST, warm: [], value: null };
const emaSlow: Ema = { span: EMA_SLOW, warm: [], value: null };

function roc(n: number): number | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1];
  const old = closes[closes.length - 1 - n];
  if (old === 0) return null;
  return ((now - old) / old) * 10000;
}
function rangeBps(): number | null {
  if (closes.length < 30) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = closes.length - 30; i < closes.length; i++) {
    if (highs[i] > hi) hi = highs[i];
    if (lows[i] < lo) lo = lows[i];
  }
  const c = closes[closes.length - 1];
  if (c === 0) return null;
  return ((hi - lo) / c) * 10000;
}
function kaufmanEr(): number | null {
  if (closes.length < 31) return null;
  const n = closes.length;
  const change = Math.abs(closes[n - 1] - closes[n - 31]);
  let vol = 0;
  for (let i = n - 30; i < n; i++) vol += Math.abs(closes[i] - closes[i - 1]);
  if (vol === 0) return 0;
  return change / vol;
}
function pureLChange(): number | null {
  if (closes.length <= PUREL_WIN || depths.length <= PUREL_WIN) return null;
  const n = closes.length;
  const now = depths[n - 1] / Math.sqrt(closes[n - 1]);
  const old = depths[n - 1 - PUREL_WIN] / Math.sqrt(closes[n - 1 - PUREL_WIN]);
  if (old === 0 || !isFinite(now) || !isFinite(old)) return null;
  return ((now - old) / old) * 10000;
}

// ---- run state ----
let filledTrades = 0;
let cid = 0;
const pending = new Map<string, 'probeBuy' | 'trim' | 'rebuy'>();
let scaling = false;
let scaleBars = 0;
let peakGainBps: number | null = null;
let exitStage = 0; // 0 none, 1 first chunk sold, sell rest next bar
let probe: 'none' | 'buySent' | 'open' = 'none';
let trim: 'none' | 'sent' | 'done' = 'none';

function nextId(prefix: string): string { return `${prefix}${++cid}`; }
// qty (qty_scale 8) for a notional at the latest close, rounded UP so the sell value clears its target.
function qtyFor(state: BarsState, notional: bigint): bigint {
  const close = state.close(SYM);
  if (close === null || close === 0n) return 0n;
  return (notional * 10_000_000n + close - 1n) / close;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): (BuyInput | SellInput)[] {
    const orders: (BuyInput | SellInput)[] = [];
    for (const bar of _batch.bars) {
      if (bar.symbol !== SYM) continue;
      closes.push(Number(bar.c));
      highs.push(Number(bar.h));
      lows.push(Number(bar.l));
      depths.push(Number(bar.c_depth[0] ?? 0));
      emaStep(emaFast, Number(bar.c));
      emaStep(emaSlow, Number(bar.c));
    }
    if (closes.length > 200) {
      const cut = closes.length - 200;
      closes.splice(0, cut); highs.splice(0, cut); lows.splice(0, cut); depths.splice(0, cut);
    }
    for (const f of _batch.fills) {
      if (f.status === 'filled') filledTrades++;
      const kind = pending.get(f.client_id);
      if (kind !== undefined) {
        pending.delete(f.client_id);
        if (kind === 'probeBuy') probe = f.status === 'filled' ? 'open' : 'none';
        else if (kind === 'trim') trim = f.status === 'filled' ? 'done' : 'none';
        else if (kind === 'rebuy') trim = f.status === 'filled' ? 'none' : 'done';
      }
    }
    if (state.warmingUp) return [];
    if (state.latest.get(SYM) === undefined) return [];
    const scoredBar = state.seq - state.warmupBars;
    if (scoredBar >= LAST_BAR) return [];
    const held = state.positions.get(SYM);
    const close = state.close(SYM);
    if (close === null) return [];
    const quota = filledTrades < 20 && scoredBar >= QUOTA_START_BAR;

    if (held !== undefined) {
      const value = state.value(SYM, held.qty);
      const cost = held.cost;
      const gainBps = cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;
      if (peakGainBps === null || gainBps > peakGainBps) peakGainBps = gainBps;
      // L5 probe: 1-bar hold, sell it all the next bar.
      if (probe === 'open') {
        orders.push({ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: nextId('x') });
        probe = 'none';
        return orders;
      }
      // L4 staged exit, second leg: sell the rest.
      if (exitStage === 1) {
        orders.push({ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: nextId('x') });
        exitStage = 0;
        scaling = false;
        peakGainBps = null;
        return orders;
      }
      // L4 initial stop / trailing stop -> staged exit, first $100 chunk.
      if (gainBps <= -STOP_BPS || (peakGainBps >= TRAIL_ARM_BPS && gainBps <= peakGainBps - TRAIL_GIVE_BPS)) {
        if (value <= CHUNK) {
          orders.push({ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: nextId('x') });
          scaling = false;
          peakGainBps = null;
        } else {
          orders.push({ side: 'sell', symbol: SYM, qty: qtyFor(state, CHUNK), max_slippage_bps: SELL_SLIP, client_id: nextId('x') });
          exitStage = 1;
        }
        return orders;
      }
      const stillScaling = scaling && scaleBars < 5;
      // L5 trim a winning hold (>= $300 value): sell $130, re-buy $127 next bar.
      if (quota && !stillScaling && trim === 'none' && value > cost && value >= HOLD_FLOOR) {
        const q = qtyFor(state, TRIM_USD);
        if (q > 0n && q < held.qty) {
          const id = nextId('t');
          pending.set(id, 'trim');
          orders.push({ side: 'sell', symbol: SYM, qty: q, max_slippage_bps: SELL_SLIP, client_id: id });
          trim = 'sent';
          return orders;
        }
      }
      // L5 re-buy after a filled trim.
      if (quota && trim === 'done') {
        if (state.cash >= REBUY_USD && state.weightRoom(SYM) >= REBUY_USD) {
          const id = nextId('r');
          pending.set(id, 'rebuy');
          orders.push({ side: 'buy', symbol: SYM, notional_quote_units: REBUY_USD, max_slippage_bps: BUY_SLIP, client_id: id });
          trim = 'sent';
        }
        return orders;
      }
      // L5 small/losing hold at bar >= 220: staged exit first, then the flat pacer resumes.
      if (quota && !stillScaling && scoredBar >= SMALL_EXIT_BAR && !(value > cost && value >= HOLD_FLOOR)) {
        if (value <= CHUNK) {
          orders.push({ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: nextId('x') });
          scaling = false;
          peakGainBps = null;
        } else {
          orders.push({ side: 'sell', symbol: SYM, qty: qtyFor(state, CHUNK), max_slippage_bps: SELL_SLIP, client_id: nextId('x') });
          exitStage = 1;
        }
        return orders;
      }
      // L3 scale-in continuation: $200/bar as 2x$100, max 5 bars, stop adding in chop.
      // When the sequence ends for any reason (full, chop, no cash/room), clear the flag so
      // L5 trim / small-exit can manage the hold instead of waiting on a dead scale-in.
      if (stillScaling) {
        if (cost >= 950_000_000n) {
          scaling = false;
        } else {
          const r = rangeBps();
          const er = kaufmanEr();
          const chop = (r !== null && r < RANGE_MIN_BPS) || (er !== null && er < ER_MIN);
          if (chop) {
            scaling = false;
          } else {
            let cashLeft = state.cash;
            let roomLeft = state.weightRoom(SYM);
            const remaining = FULL_USD - cost;
            let n = 0;
            while (n < 2 && cashLeft >= CHUNK && roomLeft >= CHUNK && remaining - BigInt(n) * CHUNK >= CHUNK) {
              orders.push({ side: 'buy', symbol: SYM, notional_quote_units: CHUNK, max_slippage_bps: BUY_SLIP, client_id: nextId('s') });
              cashLeft -= CHUNK;
              roomLeft -= CHUNK;
              n++;
            }
            if (n > 0) {
              scaleBars++;
              if (scaleBars >= 5) scaling = false;
            } else {
              scaling = false;
            }
          }
        }
      }
      return orders;
    }

    // Flat: reset per-position state.
    peakGainBps = null;
    scaling = false;
    scaleBars = 0;
    exitStage = 0;
    if (probe === 'open') probe = 'none';
    if (trim !== 'none') trim = 'none';
    // L2 trend entry: EMA(20) > EMA(48) + ROC(35) >= 52 + pureL +10 (win 22) + ROC(10) < 80, L1 clear.
    const r = rangeBps();
    const er = kaufmanEr();
    const roc35 = roc(35);
    const roc10 = roc(10);
    const pl = pureLChange();
    const l1Blocked = (r !== null && r < RANGE_MIN_BPS) || (er !== null && er < ER_MIN);
    const l2Ok = emaFast.value !== null && emaSlow.value !== null && emaFast.value > emaSlow.value
      && roc35 !== null && roc35 >= ROC_MIN_BPS
      && pl !== null && pl >= PUREL_MIN_BPS
      && roc10 !== null && roc10 < ANTI_CHASE_BPS;
    if (!l1Blocked && l2Ok && scoredBar <= ENTRY_LAST_BAR) {
      let cashLeft = state.cash;
      let roomLeft = state.weightRoom(SYM);
      let n = 0;
      while (n < 2 && cashLeft >= CHUNK && roomLeft >= CHUNK) {
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: CHUNK, max_slippage_bps: BUY_SLIP, client_id: nextId('s') });
        cashLeft -= CHUNK;
        roomLeft -= CHUNK;
        n++;
      }
      if (n > 0) { scaling = true; scaleBars = 1; }
      return orders;
    }
    // L5 micro-probe: buy $124.50 this bar, sell it the next.
    if (quota && probe === 'none' && scoredBar <= PROBE_LAST_BAR) {
      if (state.cash >= PROBE_USD && state.weightRoom(SYM) >= PROBE_USD) {
        const id = nextId('p');
        pending.set(id, 'probeBuy');
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: PROBE_USD, max_slippage_bps: BUY_SLIP, client_id: id });
        probe = 'buySent';
      }
    }
    return orders;
  },
});
