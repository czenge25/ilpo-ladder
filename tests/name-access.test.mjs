import { holdInitialSeason } from './fixtures/season-clock.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

test('roster name sessions preserve admin boundaries and correct Elo', async (t) => {
  const db = new PGlite({ extensions: { pgcrypto } });
  const admin = '00000000-0000-0000-0000-000000000001';
  await db.exec(
    `create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;grant usage on schema auth to authenticated,anon;`,
  );
  await db.exec(
    await readFile(
      new URL('../supabase/001_schema.sql', import.meta.url),
      'utf8',
    ),
  );
  for (const migration of (
    await readdir(new URL('../supabase/migrations/', import.meta.url))
  )
    .filter((f) => f.endsWith('.sql'))
    .sort())
    await db.exec(
      await readFile(
        new URL('../supabase/migrations/' + migration, import.meta.url),
        'utf8',
      ),
    );
  await holdInitialSeason(db);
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
  const unwrap = (r) => {
    if (r?.error) throw Error(r.message || r.error);
    return r;
  };
  const action = async (p) =>
    unwrap(
      (
        await db.query('select public.house_action($1::jsonb) result', [
          JSON.stringify(p),
        ])
      ).rows[0].result,
    );
  const known = new Set();
  const login = async (first, last) => {
    const key =
      String(first).trim().toLowerCase() +
      ' ' +
      String(last).trim().toLowerCase();
    const r = unwrap(
      (
        await db.query('select public.member_login($1,$2,$3,$4) result', [
          first,
          last,
          '123456',
          !known.has(key),
        ])
      ).rows[0].result,
    );
    known.add(key);
    return r;
  };
  const house = async (token) =>
    unwrap(
      (await db.query('select public.member_house($1) result', [token])).rows[0]
        .result,
    );
  const change = async (token, p) =>
    unwrap(
      (
        await db.query('select public.member_action($1,$2::jsonb) result', [
          token,
          JSON.stringify(p),
        ])
      ).rows[0].result,
    );
  let a, b, c;
  await t.test(
    'admin adds names; active normalized names are unique',
    async () => {
      await auth(true);
      for (const name of ['Alice Example', 'Bob Example', 'Casey Example'])
        await action({ action: 'add', name });
      await assert.rejects(
        () => action({ action: 'add', name: 'alice   example' }),
        /already exists/,
      );
      await assert.rejects(
        () => action({ action: 'add', name: 'Alice' }),
        /first and last/,
      );
    },
  );
  await t.test(
    'name matching tolerates case and whitespace; unlisted or incomplete names rejected',
    async () => {
      await auth(false);
      a = await login('  ALICE ', ' Example ');
      b = await login('Bob', 'Example');
      c = await login('Casey', 'Example');
      assert.equal(a.token.length, 64);
      assert.equal(a.name, 'Alice Example');
      await assert.rejects(() => login('Unknown', 'Person'), /not on/);
      await assert.rejects(() => login('Alice', ''), /first and last/);
      await assert.rejects(() => login('Alice', null), /first and last/);
    },
  );
  await t.test(
    'unauthenticated tables and invalid sessions stay inaccessible',
    async () => {
      await assert.rejects(
        () => db.query('select * from private.members'),
        /permission/,
      );
      await assert.rejects(
        () => db.query('select * from private.member_sessions'),
        /permission/,
      );
      await assert.rejects(() => house('0'.repeat(64)), /session/);
      await assert.rejects(
        () => db.query('select public.get_house()'),
        /permission/,
      );
      const d = await house(a.token);
      assert.equal(d.me, a.id);
      assert.equal(d.admin, false);
      assert.ok(d.players.every((p) => p.email === null));
    },
  );
  await t.test(
    'name sessions cannot add people, deactivate people, or claim admin',
    async () => {
      await assert.rejects(
        () =>
          change(a.token, { action: 'add', name: 'Extra Person', admin: true }),
        /Admin/,
      );
      await assert.rejects(
        () =>
          change(a.token, {
            action: 'edit',
            id: b.id,
            active: false,
            admin: true,
          }),
        /Admin/,
      );
    },
  );
  const g = '10000000-0000-0000-0000-000000000001';
  await t.test(
    'members record own games; Elo updates immediately and retries do not duplicate results',
    async () => {
      const p = { action: 'submit', id: g, winner: a.id, loser: b.id };
      await change(a.token, p);
      await change(a.token, p);
      const d = await house(a.token);
      assert.equal(d.matches.length, 1);
      assert.equal(d.matches[0].status, 'confirmed');
      assert.equal(d.players.find((x) => x.id === a.id).rating, 1016);
      assert.equal(d.players.find((x) => x.id === b.id).rating, 984);
      await assert.rejects(
        () =>
          change(c.token, {
            action: 'submit',
            id: crypto.randomUUID(),
            winner: a.id,
            loser: b.id,
          }),
        /own games/,
      );
    },
  );
  await t.test(
    'only admin can void results; Elo replays correctly',
    async () => {
      await assert.rejects(
        () => change(a.token, { action: 'void', id: g }),
        /Admin/,
      );
      await auth(true);
      await action({ action: 'void', id: g });
      await auth(false);
      assert.ok((await house(a.token)).players.every((p) => p.rating === 1000));
    },
  );
  await t.test(
    'disputed game can be restored by admin and replayed after a historical void',
    async () => {
      const earlier = '10000000-0000-0000-0000-000000000002',
        later = '10000000-0000-0000-0000-000000000003';
      await auth(false);
      await change(a.token, {
        action: 'submit',
        id: earlier,
        winner: a.id,
        loser: b.id,
      });
      await change(b.token, { action: 'dispute', id: earlier });
      assert.equal(
        (await house(a.token)).players.find((p) => p.id === a.id).rating,
        1000,
      );
      await auth(true);
      await action({ action: 'resolve', id: earlier });
      await auth(false);
      let d = await house(a.token);
      assert.equal(d.matches.find((m) => m.id === earlier).status, 'confirmed');
      assert.equal(d.players.find((p) => p.id === a.id).rating, 1016);
      await change(a.token, {
        action: 'submit',
        id: later,
        winner: a.id,
        loser: b.id,
      });
      d = await house(a.token);
      assert.ok(d.players.find((p) => p.id === a.id).rating > 1016);
      await auth(true);
      await action({ action: 'void', id: earlier });
      await auth(false);
      d = await house(a.token);
      assert.equal(d.players.find((p) => p.id === a.id).rating, 1016);
      assert.equal(d.players.find((p) => p.id === b.id).rating, 984);
      assert.equal(d.players.find((p) => p.id === a.id).wins, 1);
      await auth(true);
      await action({ action: 'void', id: later });
      await auth(false);
      assert.ok((await house(a.token)).players.every((p) => p.rating === 1000));
    },
  );
  await t.test(
    'deactivating removes access and invalidates old sessions permanently',
    async () => {
      await auth(true);
      await action({ action: 'edit', id: c.id, active: false });
      await auth(false);
      await assert.rejects(() => house(c.token), /session/);
      await assert.rejects(() => login('Casey', 'Example'), /not on/);
      await auth(true);
      await action({ action: 'edit', id: c.id, active: true });
      await auth(false);
      await assert.rejects(() => house(c.token), /session/);
      c = await login('Casey', 'Example');
    },
  );
  await t.test(
    'expired sessions and signed-out sessions cannot read or write',
    async () => {
      await db.exec('reset role');
      await db.query(
        "update private.member_sessions set expires_at=now()-interval '1 second' where member_id=$1",
        [c.id],
      );
      await auth(false);
      await assert.rejects(() => house(c.token), /expired/);
      await db.query('select public.name_sign_out($1)', [a.token]);
      await assert.rejects(() => house(a.token), /session/);
      await assert.rejects(
        () => change(a.token, { action: 'confirm', id: g }),
        /session/,
      );
    },
  );
  await db.close();
});
