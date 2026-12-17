import { runBot } from './vendor/makefun-bot.ts';
import { createCtoLadderBot } from './strategy.ts';

await runBot(createCtoLadderBot());
