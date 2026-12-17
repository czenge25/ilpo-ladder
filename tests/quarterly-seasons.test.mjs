import test from 'node:test';
import assert from 'node:assert/strict';
import { doublesDb, roster } from './fixtures/doubles-db.mjs';

test('Chicago midnight cutoffs close each quarter once and carry independent ladder seeds', async () => {
  const db = await doublesDb(undefined, { keepSeasonSchedule: true });
  try {
    const [alice, bob, casey, drew] = await roster(db);
    const rpc = async (sql, params = []) =>
      (await db.query(sql, params)).rows[0].result;
    const advance = (at) =>
      rpc('select private.advance_seasons($1) as result', [at]);
    const [singles, doubles, disputed] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    await db.query(
      `insert into private.matches(id,winner,loser,winner_partner,loser_partner,status,confirmed,confirmation_order)
    values($1,$4,$5,null,null,'confirmed','2026-12-01',nextval('private.confirmation_order')),
          ($2,$4,$5,$6,$7,'confirmed','2026-12-02',nextval('private.confirmation_order')),
          ($3,$5,$4,null,null,'disputed','2026-12-03',nextval('private.confirmation_order'))`,
      [singles, doubles, disputed, alice, bob, casey, drew],
    );
    await db.exec('select private.recalculate()');
    const stats = () =>
      rpc('select to_jsonb(m) as result from private.members m where id=$1', [
        alice,
      ]);
    const fall = await stats();
    assert.equal(await advance('2026-12-14T05:59:59.999999Z'), 1);
    assert.equal(await advance('2026-12-14T06:00:00Z'), 2);
    assert.equal(await advance('2026-12-14T06:00:00Z'), 2);
    const winter = await stats();
    assert.equal(winter.rating, 1000 + (fall.rating - 1000) / 2);
    assert.equal(winter.format_stats.singles.rating, 1008);
    assert.equal(winter.format_stats.doubles.rating, 1008);
    assert.deepEqual([winter.wins, winter.losses], [0, 0]);
    const archive = () => rpc('select private.season_overview() as result');
    const frozen = (await archive()).past[0];
    assert.equal(frozen.standings.overall[0].id, alice);
    assert.equal(frozen.standings.overall[0].wins, 2);
    assert.equal(frozen.standings.singles.length, 2);
    assert.equal(frozen.standings.doubles.length, 4);
    assert.equal(
      await rpc('select count(*)::int as result from private.current_matches'),
      0,
    );
    assert.equal(
      await rpc('select count(*)::int as result from private.matches'),
      3,
    );
    assert.equal(
      await rpc('select delta as result from private.matches where id=$1', [
        singles,
      ]),
      16,
    );
    await assert.rejects(
      () =>
        db.query(
          "select private.perform_action($1,null,true,jsonb_build_object('action','resolve','id',$2::uuid))",
          [alice, disputed],
        ),
      /closed quarter/,
    );

    const winterMatch = crypto.randomUUID();
    await db.query(
      `insert into private.matches(id,winner,loser,status,confirmed,confirmation_order)
    values($1,$2,$3,'confirmed','2027-01-02',nextval('private.confirmation_order'))`,
      [winterMatch, alice, bob],
    );
    await db.exec('select private.recalculate()');
    const winterFinal = await stats();
    assert.equal(winterFinal.wins, 1);
    assert.equal(winterFinal.format_stats.doubles.rating, 1008);
    assert.equal(await advance('2027-03-23T04:59:59.999999Z'), 2);
    assert.equal(await advance('2027-03-23T05:00:00Z'), 3);
    assert.equal(
      (await stats()).rating,
      1000 + (winterFinal.rating - 1000) / 2,
    );
    assert.deepEqual(
      (await archive()).past.map((quarter) => quarter.name),
      ['Winter 2027', 'Fall 2026'],
    );
    assert.deepEqual((await archive()).past[1], frozen);
  } finally {
    await db.close();
  }
});

test('the first authenticated request after a cutoff starts fresh history and preserves archived games', async () => {
  const db = await doublesDb(undefined, { keepSeasonSchedule: true });
  try {
    const [alice, bob] = await roster(db);
    // Move fixture deadlines relative to the real clock to exercise the normal RPC entry point.
    await db.exec(`update private.seasons set ends_at=now()+interval '1 day' where name='Fall 2026';
   update private.seasons set starts_at=now()+interval '1 day',ends_at=now()+interval '2 days' where name='Winter 2027';
   update private.seasons set starts_at=now()+interval '2 days' where name='Spring 2027';`);
    await db.query(
      "update private.members set pin_hash=extensions.crypt('123456',extensions.gen_salt('bf',4)) where id=$1",
      [alice],
    );
    const rpc = async (sql, params = []) =>
      (await db.query(sql, params)).rows[0].result;
    await db.exec('set role anon');
    const { token } = await rpc(
      "select public.member_login('Alice','Example','123456',false) as result",
    );
    const game = {
      action: 'submit',
      id: crypto.randomUUID(),
      winner: alice,
      loser: bob,
    };
    const submit = (body) =>
      rpc('select public.member_action($1,$2) as result', [
        token,
        JSON.stringify(body),
      ]);
    const summary = () =>
      rpc('select public.ladder_summary($1) as result', [token]);
    assert.equal((await submit(game)).ok, true);
    const fall = await summary();
    assert.equal(fall.match_counts.recorded, 1);
    await db.exec(`reset role;
    update private.seasons set ends_at=now()-interval '1 second' where name='Fall 2026';
    update private.seasons set starts_at=(select ends_at from private.seasons where name='Fall 2026') where name='Winter 2027';
    set role anon;`);
    assert.match(
      (await rpc("select public.ladder_summary('invalid') as result")).error,
      /sign in/,
    );
    await assert.rejects(
      () => db.query('select private.advance_seasons(now())'),
      /permission/,
    );
    const winter = await summary();
    assert.equal(winter.seasons.current.name, 'Winter 2027');
    assert.equal(winter.seasons.past.length, 1);
    assert.notEqual(winter.revision, fall.revision);
    assert.equal(winter.match_counts.recorded, 0);
    assert.deepEqual(winter.matches, []);
    const profile = await rpc(
      "select public.player_profile($1,$2,'all','singles') as result",
      [alice, token],
    );
    assert.equal(profile.chart.starting_rating, 1008);
    assert.equal(profile.results.total, 0);
    const board = await rpc('select public.member_dashboard($1) as result', [
      token,
    ]);
    assert.equal(board.streak.count, 0);
    const history = await rpc('select public.match_history($1,1) as result', [
      token,
    ]);
    assert.equal(history.total, 0);
    assert.equal((await submit(game)).ok, true);
    assert.equal((await summary()).match_counts.recorded, 0);
    assert.equal((await submit({ ...game, id: crypto.randomUUID() })).ok, true);
    assert.equal((await summary()).match_counts.recorded, 1);
  } finally {
    await db.close();
  }
});
