#!/usr/bin/env bash
# The agent and the jobs worker run as two processes on one machine (DESIGN.md): a PDF
# parse in the worker never blocks an answer stream. If either one exits, exit too, so Fly
# restarts the machine with both, rather than leaving half a service running.
node dist/index.js &
node dist/worker.js &
wait -n
exit 1
