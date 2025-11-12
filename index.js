// node index.js --url=https://your-site.example/ --hits=5000 --duration=60 --concurrency=100 --method=GET --timeout=5000

const { URL } = require('url');
const http = require('http');
const https = require('https');
const fs = require('fs');

const logStream = fs.createWriteStream('loadtest_results.log', { flags: 'a' });

function parseArgs() {
  const args = {};
  for (const a of process.argv.slice(2)) {
    const m = a.match(/^--([^=]+)=(.*)$/);
    if (m) args[m[1]] = m[2];
  }
  return args;
}

const args = parseArgs();
if (!args.url || !args.hits || !args.duration) {
  console.log('Usage: node loadtester.js --url=https://abc.com --hits=1000 --duration=60 [--concurrency=50] [--method=GET] [--timeout=5000]');
  process.exit(1);
}

const TARGET_URL = args.url;
const TOTAL_HITS = Math.max(1, parseInt(args.hits, 10));
const DURATION_SEC = Math.max(1, parseInt(args.duration, 10));
const CONCURRENCY = Math.max(1, parseInt(args.concurrency || Math.min(100, Math.ceil(TOTAL_HITS / 10)), 10));
const METHOD = (args.method || 'GET').toUpperCase();
const TIMEOUT = Math.max(1000, parseInt(args.timeout || 5000, 10));

const parsed = new URL(TARGET_URL);
const isHttps = parsed.protocol === 'https:';
const lib = isHttps ? https : http;

let sent = 0;
let success = 0;
let failures = 0;
let latencies = [];
let inFlight = 0;

const startTime = Date.now();
const endTime = startTime + DURATION_SEC * 1000;
let stopped = false;

function requestOnce() {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const opts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: METHOD,
      headers: {
        'User-Agent': 'node-loadtester/1.0',
      },
      timeout: TIMEOUT,
    };

    const req = lib.request(opts, (res) => {
      res.on('data', () => {});
      res.on('end', () => {
        const dt = Date.now() - t0;
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, time: dt });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 'timeout', time: TIMEOUT });
    });

    req.on('error', (err) => {
      resolve({ ok: false, status: err.code || 'error', time: Date.now() - t0 });
    });

    req.end();
  });
}

const ratePerSec = TOTAL_HITS / DURATION_SEC;
const tickMs = 100;
const batchPerTick = Math.max(1, Math.round(ratePerSec * (tickMs / 1000)));

console.log(`Target: ${TOTAL_HITS} hits over ${DURATION_SEC}s => ~${ratePerSec.toFixed(2)} rps`);
console.log(`Concurrency limit: ${CONCURRENCY}, batch per ${tickMs}ms: ${batchPerTick}`);
console.log('Starting... Press Ctrl+C to stop early.\n');

function printSummary(final = false) {
  const elapsedMs = Date.now() - startTime;
  const elapsedSec = Math.max(1, elapsedMs / 1000);
  const rps = (sent / elapsedSec).toFixed(2);
  const avgLatency = latencies.length ? (latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(1) : 0;
  const sorted = latencies.slice().sort((a, b) => a - b);
  const pct = (p) => {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return sorted[idx];
  };
  console.log('---');
  console.log(final ? 'FINAL SUMMARY' : 'PARTIAL SUMMARY');
  console.log(`Duration: ${(elapsedSec).toFixed(1)}s, Sent: ${sent}, Success: ${success}, Failures: ${failures}, InFlight: ${inFlight}`);
  console.log(`Observed RPS: ${rps} req/s`);
  console.log(`Avg latency: ${avgLatency} ms | p50: ${pct(50)} ms | p95: ${pct(95)} ms | p99: ${pct(99)} ms`);
  console.log('---\n');
}

let ticker = null;

function stopAndReport(final = false) {
  if (stopped) return;
  stopped = true;
  if (ticker) clearInterval(ticker);
  const waitStart = Date.now();
  const check = setInterval(() => {
    if (inFlight === 0 || Date.now() - waitStart > TIMEOUT * 2) {
      clearInterval(check);
      printSummary(final);
      logStream.end();
      process.exit(0);
    }
  }, 200);
  printSummary(final);
}

process.on('SIGINT', () => {
  console.log('\nSIGINT received — stopping test...');
  stopAndReport(false);
});

async function dispatchOne() {
  if (stopped) return;
  if (sent >= TOTAL_HITS) return;
  if (Date.now() > endTime) {
    stopAndReport(true);
    return;
  }
  if (inFlight >= CONCURRENCY) return;
  sent += 1;
  inFlight += 1;

  try {
    const res = await requestOnce();
    latencies.push(res.time);

    const statusText = res.ok ? '✅ SUCCESS' : '❌ FAIL';
    console.log(`#${sent} ${statusText} | Status: ${res.status} | Time: ${res.time} ms`);

    logStream.write(`${Date.now()},${sent},${res.status},${res.time}\n`);

    if (res.ok) success += 1;
    else failures += 1;
  } catch (e) {
    failures += 1;
    console.log(`#${sent} ❌ ERROR | ${e.message || 'unknown error'}`);
  } finally {
    inFlight -= 1;
  }

  if (sent >= TOTAL_HITS && inFlight === 0) {
    stopAndReport(true);
  }
}

ticker = setInterval(() => {
  if (stopped) return;
  for (let i = 0; i < batchPerTick; i++) {
    if (sent >= TOTAL_HITS) break;
    if (inFlight >= CONCURRENCY) break;
    dispatchOne().catch(() => {});
  }
  if (Date.now() > endTime) {
    stopAndReport(true);
  }
}, tickMs);
