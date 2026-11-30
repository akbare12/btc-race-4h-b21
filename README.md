# Apex-Ultra V8 V17 — BTC scalp race bot (btc-race-4h-20261129-1500)

5-Layer Apex-Ultra V8 scalper for the BTC 4h race on 1-minute CBBTC/USDC bars.

## Layers

1. **L1 Anti-Chop** — block entry when the 30-minute range is under 58 bps or Kaufman efficiency ratio (30) is under 0.33.
2. **L2 Trend + Pure-LP** — enter only when EMA(20) > EMA(48), ROC(35) ≥ 52 bps, pure liquidity (c_depth / sqrt(close)) is up ≥ +10 bps over 22 bars, and anti-chase ROC(10) < 80 bps.
3. **L3 Scale-in** — $200/bar as 2×$100 chunks, max 5 bars (full $1,000); buy max_slippage_bps 12.
4. **L4 Stop & Staged Exit** — initial stop −76 bps; after +30 bps profit, trailing stop 112 bps from the peak; staged exit in 2 bars ($100 chunk, then the rest). Sell max_slippage_bps 100.
5. **L5 Quota Engine** — from scored bar 200, while filled trades < 20: flat → micro-probe $124.50 (buy one bar, sell the next); a winning hold (value ≥ $300 and above cost) → trim $130 then re-buy $127; a losing/small hold at bar ≥ 220 → staged exit first, then the flat pacer resumes. Rejected probe/trim orders are retried the next bar.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only, deterministic).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim (excluded from authorship).
- `LICENSE` — MIT.

## Run

Graded with the kit's `grade-local --driver process`. The bot speaks agent-fun/bars-replay/v1 via the SDK shim: one reply per batch, echoing its seq.
