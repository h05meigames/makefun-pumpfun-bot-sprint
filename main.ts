// Pump.fun replay bot: slow-build scalper with an early partial bank and a
// short-lived runner. See strategy.ts for the full design and the measured
// evidence behind each rule.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
