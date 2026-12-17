import { holdInitialSeason } from './fixtures/season-clock.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

test('lightweight ladder summaries and on-demand player histories preserve ratings, access, and quotas', async (t) => {
  const db = new PGlite({ extensions: { pgcrypto } });
  try {
    await db.exec(
      `create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;grant usage on schema auth to authenticated,anon;`,
    );
    await db.exec(
      await readFile(
        new URL('../supabase/001_schema.sql', import.meta.url),
        'utf8',
      ),
    );
    for (const f of (
      await readdir(new URL('../supabase/migrations/', import.meta.url))
    )
      .filter((f) => f.endsWith('.sql'))
      .sort())
      await db.exec(
        await readFile(
          new URL('../supabase/migrations/' + f, import.meta.url),
          'utf8',
        ),
      );
    await holdInitialSeason(db);
    const [a, b, c] = (
      await db.query(
        "insert into private.members(name,pin_hash) values('Alice Example',extensions.crypt('123456',extensions.gen_salt('bf',4))),('Bob Example',extensions.crypt('123456',extensions.gen_salt('bf',4))),('Casey Example',extensions.crypt('123456',extensions.gen_salt('bf',4))) returning id",
      )
    ).rows.map((p) => p.id);
    await db.query(
      "insert into private.matches(id,winner,loser,status,created,confirmed,confirmation_order) select gen_random_uuid(),case when i%3=0 then $2::uuid else $1::uuid end,case when i%3=0 then $1::uuid else $2::uuid end,'confirmed','2026-01-01'::timestamptz+i*interval '1 minute','2026-01-01'::timestamptz+i*interval '1 minute',i from generate_series(1,63) i",
      [a, b],
    );
    await db.exec('select private.recalculate()');
    const admin = '00000000-0000-0000-0000-000000000001';
    await db.query('insert into auth.users values($1,$2,now())', [
      admin,
      'admin@example.test',
    ]);
    await db.query('insert into private.admins values($1)', [admin]);
    const auth = async (on) => {
      await db.exec('reset role');
      await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
        on ? admin : '',
      ]);
      await db.exec(on ? 'set role authenticated' : 'set role anon');
    };
    await auth(false);
    const token = (
      await db.query(
        "select public.member_login('Alice','Example','123456',false) result",
      )
    ).rows[0].result.token;
    const summary = async (session = token) =>
      (await db.query('select public.ladder_summary($1) result', [session]))
        .rows[0].result;
    const profile = async (id, range = 'recent', session = token) =>
      (
        await db.query('select public.player_profile($1,$2,$3) result', [
          id,
          session,
          range,
        ])
      ).rows[0].result;
    const results = async (page, id = a) =>
      (
        await db.query('select public.player_results($1,$2,$3) result', [
          id,
          token,
          page,
        ])
      ).rows[0].result;
    await t.test(
      'summary has no player histories or global matchup payload and only three recent results',
      async () => {
        const d = await summary();
        assert.ok(d.players.every((p) => !('history' in p)));
        assert.equal(d.head_to_head, undefined);
        assert.equal(d.matches.length, 3);
        assert.equal(d.match_counts.recorded, 63);
        assert.equal(typeof d.revision, 'string');
        assert.equal(d.me, a);
        assert.ok(d.players.every((p) => p.email === null));
      },
    );
    await t.test(
      'last fifty points use the true preceding rating and preserve game order',
      async () => {
        const recent = await profile(a),
          all = await profile(a, 'all');
        assert.equal(recent.chart.history.length, 50);
        assert.equal(all.chart.history.length, 63);
        assert.equal(recent.chart.start_game, 13);
        assert.equal(
          recent.chart.starting_rating,
          all.chart.history[12].rating,
        );
        assert.equal(all.chart.start_game, 0);
        assert.equal(all.chart.starting_rating, 1000);
        assert.deepEqual(recent.chart.history, all.chart.history.slice(13));
        assert.equal(recent.player.rating, all.chart.history.at(-1).rating);
      },
    );
    await t.test(
      'profile returns ten initial results and full personalized and overall matchup totals',
      async () => {
        const d = await profile(b);
        assert.equal(d.results.matches.length, 10);
        assert.equal(d.results.total, 63);
        assert.equal(d.your_head_to_head.wins, 42);
        assert.equal(d.your_head_to_head.losses, 21);
        assert.equal(d.head_to_head.find((p) => p.id === a).wins, 21);
        assert.equal(d.head_to_head.find((p) => p.id === a).losses, 42);
        assert.equal(d.player.pin_hash, undefined);
      },
    );
    await t.test(
      'older results are fetched separately, with bounded pages and no chart payload',
      async () => {
        const one = await results(1),
          two = await results(2),
          last = await results(999);
        assert.equal(two.matches.length, 10);
        assert.ok(
          two.matches.every((g) => !one.matches.some((p) => p.id === g.id)),
        );
        assert.equal(two.chart, undefined);
        assert.equal(last.page, 7);
        assert.equal(last.matches.length, 3);
        assert.match((await results(0)).message, /at least 1/);
      },
    );
    await t.test(
      'new players get a flat 1000 baseline, zero results, and a zero-game matchup',
      async () => {
        const d = await profile(c);
        assert.equal(d.chart.starting_rating, 1000);
        assert.deepEqual(d.chart.history, []);
        assert.deepEqual(d.results.matches, []);
        assert.deepEqual(d.your_head_to_head, { wins: 0, losses: 0 });
        assert.equal((await results(100, c)).page, 1);
      },
    );
    await t.test(
      'new endpoints reject missing/invalid sessions and inaccessible helpers',
      async () => {
        assert.ok((await summary(null)).error);
        assert.ok((await profile(a, 'recent', 'invalid')).error);
        assert.ok((await profile(crypto.randomUUID())).error);
        assert.match(
          (await profile(a, 'invalid')).message,
          /recent or all-time/,
        );
        for (const sql of [
          'select private.summary_data(null)',
          "select private.player_profile_data(null,'{}')",
          "select private.player_results_data(null,'{}')",
        ])
          await assert.rejects(() => db.query(sql), /permission/);
      },
    );
    await t.test(
      'authenticated admins can load profiles without a fabricated member identity',
      async () => {
        await auth(true);
        assert.equal((await summary(null)).admin, true);
        const d = await profile(a, 'recent', null);
        assert.equal(d.chart.history.length, 50);
        assert.equal(d.your_head_to_head, null);
        await auth(false);
      },
    );
    await t.test(
      'all endpoints charge the existing shared read budget',
      async () => {
        await db.exec(
          'reset role;delete from private.rpc_rate_limits where scope is not null;',
        );
        await auth(false);
        for (let i = 0; i < 40; i++) {
          assert.ok((await summary()).players);
          assert.ok((await profile(a)).chart);
          assert.ok((await results(2)).matches);
        }
        assert.equal((await summary()).code, 'RATE_LIMITED');
        assert.equal((await profile(a)).code, 'RATE_LIMITED');
        assert.equal((await results(3)).code, 'RATE_LIMITED');
        await db.exec(
          'reset role;delete from private.rpc_rate_limits where scope is not null;',
        );
        await auth(false);
      },
    );
    await t.test(
      'game changes invalidate the revision and refreshed profile/chart stats remain consistent',
      async () => {
        const before = await summary(),
          original = await profile(a, 'all');
        await db.exec('reset role');
        const oldest = (
          await db.query(
            "select id from private.matches where status='confirmed' order by confirmation_order limit 1",
          )
        ).rows[0].id;
        await auth(true);
        const r = (
          await db.query('select public.house_action($1::jsonb) result', [
            JSON.stringify({ action: 'void', id: oldest }),
          ])
        ).rows[0].result;
        assert.equal(r.ok, true);
        await auth(false);
        const after = await summary(),
          updated = await profile(a, 'all');
        assert.notEqual(after.revision, before.revision);
        assert.equal(updated.chart.total_games, 62);
        assert.equal(updated.chart.history.length, 62);
        assert.notEqual(updated.player.rating, original.player.rating);
        assert.equal(
          updated.player.rating,
          updated.chart.history.at(-1).rating,
        );
      },
    );
    await t.test(
      'old main endpoints keep complete histories until the branch is activated',
      async () => {
        const old = (
          await db.query('select public.member_house($1) result', [token])
        ).rows[0].result;
        assert.equal(old.players.find((p) => p.id === a).history.length, 62);
        assert.ok(old.head_to_head);
        const compact = await summary();
        assert.ok(
          JSON.stringify(compact).length < JSON.stringify(old).length / 2,
        );
      },
    );
  } finally {
    await db.close();
  }
});
