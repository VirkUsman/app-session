// Latency and throughput. Run with `npm run bench`; set DATABASE_URL to
// include the Postgres numbers.
import { performance } from "node:perf_hooks";

import pg from "pg";

import { SessionService } from "../src/sessions.js";
import { MemoryStore } from "../src/store/memory.js";
import { PostgresStore } from "../src/store/postgres.js";
import type { Store } from "../src/store/store.js";
import { signAccess, verifyAccess, newRefreshToken, hashRefreshToken } from "../src/tokens/tokens.js";

const SECRET = "a-secret-that-is-at-least-thirty-two-chars";

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

function micro(name: string, n: number, fn: () => void): void {
  for (let i = 0; i < n / 10; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < n; i++) fn();
  const ms = performance.now() - t0;
  console.log(`| ${name} | ${Math.round((n / ms) * 1000).toLocaleString("en")} ops/s | ${((ms / n) * 1000).toFixed(2)} us/op |`);
}

async function load(name: string, store: Store, workers: number, perWorker: number): Promise<void> {
  const svc = new SessionService(store, SECRET);
  // One session per worker, each refreshing its own chain, which is how
  // real traffic looks: a token is only ever refreshed by one device.
  const sessions = await Promise.all(
    Array.from({ length: workers }, (_, i) => svc.signIn(`bench-${i}`, "d")),
  );
  const lat: number[] = [];
  const t0 = performance.now();
  await Promise.all(
    sessions.map(async (s) => {
      let tok = s.refreshToken;
      for (let i = 0; i < perWorker; i++) {
        const a = performance.now();
        const next = await svc.refresh(tok, "d");
        lat.push(performance.now() - a);
        tok = next.refreshToken;
      }
    }),
  );
  const secs = (performance.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  const n = workers * perWorker;
  console.log(
    `| refresh, ${name}, ${workers} concurrent | ${Math.round(n / secs).toLocaleString("en")}/s | ` +
      `${pct(lat, 50).toFixed(2)} | ${pct(lat, 95).toFixed(2)} | ${pct(lat, 99).toFixed(2)} |`,
  );
}

async function main(): Promise<void> {
  console.log(`node ${process.version}, ${process.platform}/${process.arch}\n`);
  console.log("| CPU-only | throughput | cost |\n|---|---|---|");
  const claims = { sub: "u", did: "d", sid: "s", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 900 };
  const tok = signAccess(claims, SECRET);
  micro("signAccess", 200_000, () => void signAccess(claims, SECRET));
  micro("verifyAccess", 200_000, () => void verifyAccess(tok, SECRET));
  micro("newRefreshToken + hash", 200_000, () => void hashRefreshToken(newRefreshToken()));

  console.log("\n| path | throughput | p50 ms | p95 ms | p99 ms |\n|---|---|---|---|---|");
  await load("memory store", new MemoryStore(), 1, 20_000);
  const dsn = process.env["DATABASE_URL"];
  if (dsn) {
    const pool = new pg.Pool({ connectionString: dsn, max: 20 });
    const store = new PostgresStore(pool);
    await store.migrate();
    await pool.query("TRUNCATE sessions, used_token_hashes CASCADE");
    await load("postgres", store, 1, 2_000);
    await load("postgres", store, 16, 500);
    await load("postgres", store, 64, 200);
    await pool.query("TRUNCATE sessions, used_token_hashes CASCADE");
    await pool.end();
  }
}

await main();
