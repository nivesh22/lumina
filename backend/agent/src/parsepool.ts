import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { env } from './env.js';

const log = pino({ level: env.logLevel });

/**
 * Page parsing off the main thread. JSDOM + Readability cost 100–800 ms of synchronous CPU
 * per page, and with 4 answers in flight reading 5 pages each that blocked the event loop
 * for seconds: every other answer's first token waited behind someone else's parse. The
 * bench measured it as a TTFT p95 of 2.7 s with ~1.5 s unaccounted for.
 *
 * A small fixed pool; a parse that runs past PARSE_TIMEOUT_MS kills its worker (a page that
 * sends Readability into a pathological case) and a fresh one takes its place.
 */
// One worker per core, up to 3: the main thread mostly waits on the network, and parsing is
// the CPU-heavy part. (cores - 1 left a 2-vCPU machine with a single parse worker.)
const SIZE = Math.max(1, Math.min(3, availableParallelism()));
const PARSE_TIMEOUT_MS = 5000;
// Same extension as this file: .ts under tsx in dev, .js from dist in production.
const EXT = extname(fileURLToPath(import.meta.url));
const WORKER_FILE = new URL(`./parse-worker${EXT}`, import.meta.url);

/**
 * In production the compiled .js worker loads directly. Under tsx (dev) the TypeScript
 * loader is not active inside worker threads, so the worker first registers it, then loads.
 */
function newWorker(): Worker {
  if (EXT !== '.ts') return new Worker(WORKER_FILE);
  const boot = `import('tsx/esm/api').then((m) => m.register()).then(() => import(${JSON.stringify(WORKER_FILE.href)}));`;
  return new Worker(boot, { eval: true });
}

interface Task {
  id: number;
  html: string;
  url: string;
  resolve: (r: { title: string; text: string }) => void;
  reject: (e: Error) => void;
}
interface Slot {
  worker: Worker;
  task: Task | null;
  timer?: NodeJS.Timeout;
}

let nextId = 1;
const queue: Task[] = [];
const slots: Slot[] = [];

function spawn(): Slot {
  const slot: Slot = { worker: newWorker(), task: null };
  slot.worker.on('message', (m: { id: number; ok: boolean; title?: string; text?: string; error?: string }) => {
    const task = slot.task;
    if (!task || task.id !== m.id) return;
    clearTimeout(slot.timer);
    slot.task = null;
    if (m.ok) task.resolve({ title: m.title!, text: m.text! });
    else task.reject(new Error(m.error ?? 'parse failed'));
    pump();
  });
  slot.worker.on('error', (err) => replace(slot, `parse worker crashed: ${err.message}`));
  slot.worker.unref();
  return slot;
}

/** Fail the slot's task, throw the worker away, and put a fresh one in its place. */
function replace(slot: Slot, reason: string): void {
  clearTimeout(slot.timer);
  slot.task?.reject(new Error(reason));
  slot.task = null;
  void slot.worker.terminate().catch(() => undefined);
  const i = slots.indexOf(slot);
  if (i >= 0) slots[i] = spawn();
  log.warn({ reason }, 'parse worker replaced');
  pump();
}

function pump(): void {
  while (slots.length < SIZE) slots.push(spawn());
  for (const slot of slots) {
    if (slot.task || !queue.length) continue;
    const task = queue.shift()!;
    slot.task = task;
    slot.timer = setTimeout(() => replace(slot, `parse took over ${PARSE_TIMEOUT_MS} ms`), PARSE_TIMEOUT_MS);
    slot.worker.postMessage({ id: task.id, html: task.html, url: task.url });
  }
}

/** Start the workers at boot, so the first answer does not pay for their startup. */
export function warmParsePool(): void {
  pump();
}

/** Parse HTML into readable text on a worker thread. */
export function parseInWorker(html: string, url: string): Promise<{ title: string; text: string }> {
  return new Promise((resolve, reject) => {
    queue.push({ id: nextId++, html, url, resolve, reject });
    pump();
  });
}
