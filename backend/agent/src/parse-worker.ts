/** A parse worker: receives raw HTML, returns readable text. See parsepool.ts. */
import { parentPort } from 'node:worker_threads';
import { extractReadable } from './readable.js';

parentPort?.on('message', (task: { id: number; html: string; url: string }) => {
  try {
    const { title, text } = extractReadable(task.html, task.url);
    parentPort?.postMessage({ id: task.id, ok: true, title, text });
  } catch (err) {
    parentPort?.postMessage({ id: task.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
