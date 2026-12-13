// Pump.fun 6h Free Paper Replay bot (u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).
//
// Two engines, chosen for robustness on a future 6h window rather than dev-window fit:
//   1. Completion rides — the profit engine. When a curve's real SOL reserve pushes through
//      ~45 SOL with heavy, sustained net inflow still arriving (12+ SOL over 30 slots and
//      20+ over 100), the curve is on its way to completion (~85 SOL migrates). Buy into
//      that strength, add while inflow persists, and give the ride room: loose trailing
//      stop, exit on a creator sell or a 30% drawdown from cost. Tight stops shake rides
//      out before completion, so the exits stay wide on purpose.
//   2. Launch snipes — small, fast, and mostly there to keep the guardrail coin count fed:
//      a tiny buy in the first slots of a clean launch (small dev buy, dev has not sold,
//      almost no other buyers yet), out on +30% / -12% / a few slots, whichever comes first.
// Guardrail probes top up the round-trip coin count when pacing lags, and an equity brake
// halves size at 20% drawdown and stops new entries at 35%, well inside the 50% guardrail.
//
// Deterministic: no clock, no randomness, iteration over insertion-ordered maps only.
// hello -> batch -> orders; every decision is made from the batch's events, marks and fills.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
