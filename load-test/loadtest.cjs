// Drop AI — backend load-test runner (runs on YOUR machine, not the VM).
// Zero dependencies, Node 18+ (uses built-in http/https only).
//
// Why this exists: the VM's egress proxy collapses past ~1000 concurrent TLS
// connections, so staged load tests (200 -> 500 -> 1000 -> 3000 -> 5000 -> 10000)
// must run from a real machine. This script fires N concurrent GETs at the real
// desktop download path and reports success rate, 429s and latency percentiles.
//
// Usage:
//   node loadtest.js --stage 200        # single stage, 200 concurrent users
//   node loadtest.js --all              # all six stages, 30s cooldown between
//   node loadtest.js --stage 1000 --url <download-url>
//   node loadtest.js --stage 500 --requests 2000   # 2000 total, 500 at a time
//
// Target default: "Click 06" preset (88 KB) — small enough that the test
// measures connection handling, not your bandwidth.
//   https://mcpagent.cloud/api/presets/6ad4d9e00f9ef8736329e2fa/download
//
// IMPORTANT: the server currently rate-limits /api/presets to 300 req / 60s.
// Every request past that returns 429 — expected. The script counts 429s
// separately so they don't pollute latency numbers. For a true capacity test,
// ask for the limiter to be raised/whitelisted for the test window first.

const http = require('http');
const https = require('https');

const DEFAULT_URL = 'https://mcpagent.cloud/api/presets/6ad4d9e00f9ef8736329e2fa/download';
const STAGES = [200, 500, 1000, 3000, 5000, 10000];

function parseArgs() {
  const a = { url: DEFAULT_URL, stage: 0, requests: 0, all: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url') a.url = argv[++i];
    else if (argv[i] === '--stage') a.stage = Number(argv[++i]);
    else if (argv[i] === '--requests') a.requests = Number(argv[++i]);
    else if (argv[i] === '--all') a.all = true;
  }
  return a;
}

function makeAgent(url, sockets) {
  const opts = { keepAlive: true, maxSockets: sockets, maxFreeSockets: sockets, timeout: 90000 };
  return url.startsWith('https') ? new https.Agent(opts) : new http.Agent(opts);
}

function oneRequest(url, agent) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { agent }, (res) => {
      let bytes = 0;
      res.on('data', (c) => { bytes += c.length; });
      res.on('end', () => resolve({
        ok: res.statusCode === 200,
        status: res.statusCode,
        ms: Date.now() - t0,
        bytes,
      }));
      res.on('error', (e) => resolve({ ok: false, status: -1, ms: Date.now() - t0, err: e.message }));
    });
    req.on('error', (e) => resolve({ ok: false, status: -1, ms: Date.now() - t0, err: e.message }));
    req.setTimeout(90000, () => { req.destroy(new Error('timeout')); });
  });
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function runStage(url, concurrency, total) {
  const agent = makeAgent(url, Math.max(concurrency, 1000));
  const lat = [];
  let ok = 0, r429 = 0, other = 0, bytes = 0;
  const errors = {};
  const t0 = Date.now();
  let launched = 0, done = 0;

  await new Promise((resolve) => {
    const launch = () => {
      while (launched < total && (launched - done) < concurrency) {
        launched++;
        oneRequest(url, agent).then((r) => {
          done++;
          if (r.ok) { ok++; lat.push(r.ms); bytes += r.bytes; }
          else if (r.status === 429) r429++;
          else { other++; errors[r.status + ':' + (r.err || '')] = (errors[r.status + ':' + (r.err || '')] || 0) + 1; }
          if (done === total) resolve();
          else launch();
        });
      }
    };
    launch();
  });

  const secs = (Date.now() - t0) / 1000;
  lat.sort((x, y) => x - y);
  agent.destroy();
  return {
    concurrency, total, ok, r429, other, errors,
    secs: +secs.toFixed(1),
    rps: +((ok + r429 + other) / secs).toFixed(1),
    mb: +(bytes / 1048576).toFixed(1),
    p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99),
    max: lat.length ? lat[lat.length - 1] : 0,
  };
}

function report(r) {
  console.log(`\n--- stage: ${r.concurrency} concurrent x ${r.total} requests ---`);
  console.log(`200 OK: ${r.ok} | 429 rate-limited: ${r.r429} | other errors: ${r.other}`);
  if (r.other) console.log('error breakdown:', JSON.stringify(r.errors));
  console.log(`time: ${r.secs}s | throughput: ${r.rps} req/s | downloaded: ${r.mb} MB`);
  console.log(`latency p50/p95/p99/max (ms): ${r.p50} / ${r.p95} / ${r.p99} / ${r.max}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const a = parseArgs();
  const stages = a.all ? STAGES : (a.stage ? [a.stage] : null);
  if (!stages) {
    console.log('Usage: node loadtest.js --stage 200 | --all [--url <url>] [--requests <n>]');
    process.exit(1);
  }
  console.log('target:', a.url);
  console.log('node:', process.version, '| platform:', process.platform);
  for (const s of stages) {
    const total = a.requests || s;
    report(await runStage(a.url, s, total));
    if (a.all && s !== stages[stages.length - 1]) {
      console.log('cooldown 30s...');
      await sleep(30000);
    }
  }
  console.log('\ndone.');
  process.exit(0); // explicit: never let a stray keep-alive socket hang the run
})().catch((e) => { console.error('fatal:', e.message); process.exit(1); });
