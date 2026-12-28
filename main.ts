// Sandbox entrypoint for predicted-predictions-week-01 (Node 22, stdlib only).
// Copies PREDICTED.json (the bind-by-receipt file) to /output/PREDICTED.json.
// The live bot in node/bot.mjs runs on the entrant's own infrastructure;
// this sandbox has no network and env_secrets: false.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
  console.log('PREDICTED.json copied to output');
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
