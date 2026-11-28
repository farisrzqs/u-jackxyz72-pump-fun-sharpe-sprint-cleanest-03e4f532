// Entrypoint for the pump.fun Sharpe sprint entry (paper trading only).
// The grader runs this as `node /bot/main.ts`; the strategy lives in
// strategy.ts and talks to the harness through the vendored SDK shim.

import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
