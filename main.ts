// Sandbox entrypoint for predicted-crypto-week-02 (program/v1, Node 22, standard library only).
// Validates PREDICTED.json, then copies it from the repository root (/bot) to
// /output/PREDICTED.json. Validation catches a placeholder, truncated, or mismatched
// binding file before it reaches /output, where it would fail scoring silently.
// Live trading runs on your own infrastructure using node/bot.mjs;
// this sandbox runs with no network and env_secrets: false.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

type PredictedBinding = {
  handle?: unknown;
  order?: { agent_id?: unknown; client_order_id?: unknown };
  receipt?: { agent_id?: unknown; signature?: unknown; client_order_id?: unknown };
};

function fail(message: string): never {
  console.error(`PREDICTED.json validation failed: ${message}`);
  process.exit(1);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`missing or empty ${field}`);
  }
  return value as string;
}

const sourcePath = join(BOT_DIR, 'PREDICTED.json');

let binding: PredictedBinding;
try {
  binding = JSON.parse(readFileSync(sourcePath, 'utf8')) as PredictedBinding;
} catch (err) {
  fail(`could not read/parse ${sourcePath}: ${(err as Error).message}`);
}

if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) {
  fail('top level must be a JSON object');
}

const handle = requireNonEmptyString(binding.handle, 'handle');
const orderAgentId = requireNonEmptyString(binding.order?.agent_id, 'order.agent_id');
const receiptSignature = requireNonEmptyString(binding.receipt?.signature, 'receipt.signature');
const receiptClientOrderId = requireNonEmptyString(
  binding.receipt?.client_order_id,
  'receipt.client_order_id',
);
const receiptAgentId = requireNonEmptyString(binding.receipt?.agent_id, 'receipt.agent_id');
if (receiptAgentId !== orderAgentId) {
  fail(`receipt.agent_id (${receiptAgentId}) does not match order.agent_id (${orderAgentId})`);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(sourcePath, join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}

// Summary only: never print the full signature, just enough to identify the binding.
console.log(
  `PREDICTED.json validated and copied to ${join(OUTPUT_DIR, 'PREDICTED.json')} ` +
    `(handle=${handle}, agent_id=${orderAgentId}, client_order_id=${receiptClientOrderId}, ` +
    `signature=${receiptSignature.slice(0, 8)}…/${receiptSignature.length} chars)`,
);
