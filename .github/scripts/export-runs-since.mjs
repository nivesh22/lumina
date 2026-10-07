#!/usr/bin/env node
/**
 * Export the run logs written since a given time into runs/<requestId>.json, for the graded
 * eval's trajectory gate (gate 3). Used by .github/workflows/eval.yml.
 *
 *   node .github/scripts/export-runs-since.mjs 2026-10-07T00:00:00Z
 *
 * Why not scripts/export-runs.mjs: it takes the newest 500 runs of any origin, which pulls in
 * local test runs (some broken on purpose) that have nothing to do with the deployed app, and
 * it drops `depth`, which rule R2 needs to tell a deep run from a quick one. This writes the
 * full RunLog shape for exactly the runs the workflow's own workload produced.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MongoClient } from 'mongodb';

const since = new Date(process.argv[2] ?? '');
if (Number.isNaN(since.getTime())) {
  console.error('usage: export-runs-since.mjs <ISO time>');
  process.exit(2);
}
if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is not set.');
  process.exit(2);
}

const outDir = join(process.cwd(), 'runs');
mkdirSync(outDir, { recursive: true });
const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
try {
  await client.connect();
  const runs = await client
    .db(process.env.MONGODB_DB ?? 'lumina')
    .collection('runs')
    .find({ createdAt: { $gte: since } }, { sort: { createdAt: 1 } })
    .toArray();
  for (const run of runs) {
    const { tokens, wallClockSec, costUsd, terminated, depth, toolCalls } = run;
    writeFileSync(
      join(outDir, `${run.requestId}.json`),
      JSON.stringify({ tokens, wallClockSec, costUsd, terminated, depth, toolCalls }, null, 2)
    );
  }
  const notDone = runs.filter((r) => r.terminated !== 'done').length;
  console.log(`wrote ${runs.length} run log(s) since ${since.toISOString()} to runs/ (${notDone} not done)`);
} finally {
  await client.close();
}
