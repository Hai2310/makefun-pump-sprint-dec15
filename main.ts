import { runBot } from './vendor/makefun-bot.ts';
import { createHarvestBot } from './strategy.ts';

await runBot(createHarvestBot());
