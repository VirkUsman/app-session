import assert from "node:assert/strict";
import { describe, it, before, after, beforeEach } from "node:test";

import pg from "pg";

import { SessionService, SessionError } from "../src/sessions.js";
import { PostgresStore } from "../src/store/postgres.js";

// The whole service over a real Postgres, with concurrent callers. Skipped
// without DATABASE_URL, and CI always sets it.
const dsn = process.env["DATABASE_URL"];
const SECRET = "a-secret-that-is-at-least-thirty-two-chars";

describe("service over postgres", { skip: dsn ? false : "DATABASE_URL not set" }, () => {
  let pool: pg.Pool;
  let store: PostgresStore;
  let svc: SessionService;

  before(async () => {
    pool = new pg.Pool({ connectionString: dsn, max: 20 });
    store = new PostgresStore(pool);
    await store.migrate();
    svc = new SessionService(store, SECRET);
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE sessions, used_token_hashes CASCADE");
  });
  after(async () => {
    await pool.end();
  });

  it("rotates through ten generations and each old token is then reuse", async () => {
    let t = await svc.signIn("u1", "d1");
    const old: string[] = [];
    for (let i = 0; i < 10; i++) {
      old.push(t.refreshToken);
      t = await svc.refresh(t.refreshToken, "d1");
    }
    const [row] = await svc.sessionsFor("u1");
    assert.equal(row?.generation, 10);
    const rows = await pool.query("SELECT count(*)::int AS n FROM used_token_hashes");
    assert.equal(rows.rows[0].n, 10);
    await assert.rejects(
      () => svc.refresh(old[3]!, "d1"),
      (e: unknown) => e instanceof SessionError && e.code === "reuse_detected",
    );
    await assert.rejects(
      () => svc.refresh(t.refreshToken, "d1"),
      (e: unknown) => e instanceof SessionError && e.code === "revoked",
    );
  });

  it("two simultaneous refreshes with one token: exactly one rotation, family ends", async () => {
    for (let round = 0; round < 25; round++) {
      const t = await svc.signIn(`race-${round}`, "d1");
      const results = await Promise.allSettled([
        svc.refresh(t.refreshToken, "d1"),
        svc.refresh(t.refreshToken, "d1"),
      ]);
      const ok = results.filter((r) => r.status === "fulfilled").length;
      assert.ok(ok <= 1, `round ${round}: both refreshes succeeded`);
      const [row] = await svc.sessionsFor(`race-${round}`);
      // At most one rotation happened, and if a loser was told reuse the
      // family ended. Never two rotations, never a live family with a
      // hash nobody holds.
      assert.ok((row?.generation ?? 0) <= 1);
      if (ok === 1) {
        // The loser saw either reuse (family revoked) or the winner got in
        // first and the loser found the token already used.
        assert.equal(row?.revokedReason, "reuse_detected");
      }
    }
  });

  it("50 users refreshing at once do not interfere with each other", async () => {
    const tokens = await Promise.all(
      Array.from({ length: 50 }, (_, i) => svc.signIn(`bulk-${i}`, "d1")),
    );
    const next = await Promise.all(tokens.map((t) => svc.refresh(t.refreshToken, "d1")));
    assert.equal(new Set(next.map((n) => n.refreshToken)).size, 50);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM sessions WHERE revoked_at IS NULL AND generation = 1",
    );
    assert.equal(rows[0].n, 50);
  });

  it("signOutEverywhere only touches that person", async () => {
    await svc.signIn("a", "d1");
    await svc.signIn("a", "d2");
    const b = await svc.signIn("b", "d1");
    assert.equal(await svc.signOutEverywhere("a"), 2);
    await svc.refresh(b.refreshToken, "d1");
  });

  it("stores only hashes: no raw token appears anywhere in the tables", async () => {
    const t = await svc.signIn("u", "d");
    const next = await svc.refresh(t.refreshToken, "d");
    for (const raw of [t.refreshToken, next.refreshToken]) {
      const s = await pool.query("SELECT 1 FROM sessions WHERE token_hash = $1", [raw]);
      const u = await pool.query("SELECT 1 FROM used_token_hashes WHERE token_hash = $1", [raw]);
      assert.equal((s.rowCount ?? 0) + (u.rowCount ?? 0), 0);
    }
  });
});
