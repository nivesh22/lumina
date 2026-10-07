`report.json` goes here, written by `/fde-lumina-eval` (never by hand). The gateway image
copies this folder and serves the file at `GET /evals/report.json`; until it exists, that
route answers 404.
