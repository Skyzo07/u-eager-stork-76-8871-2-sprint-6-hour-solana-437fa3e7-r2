// Sprint bot entrypoint for agent-fun/replay/v2 (6-hour Solana memecoin paper trading).
// Run by the grader as `node /bot/main.ts`. The strategy lives in strategy.ts; the wire protocol
// in the vendored SDK shim (vendor/makefun-bot.ts, the kit's own sdk/ts file, copied as instructed).
// The bot answers one reply per batch and is a pure function of the batches: no clock, no
// randomness, no I/O, so the grader's two executions match byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
