import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source = await readFile(
  new URL('../src/profileCache.ts', import.meta.url),
  'utf8',
);
const js = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const { createProfileCache } = await import(
  'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
);
test('profile cache coalesces requests and reuses successful profile data', async () => {
  const cache = createProfileCache();
  let requests = 0;
  const loader = async () => {
    requests++;
    return { rating: 1016 };
  };
  const [a, b] = await Promise.all([
    cache.get('member:a:r1:profile:b:recent', loader),
    cache.get('member:a:r1:profile:b:recent', loader),
  ]);
  assert.equal(requests, 1);
  assert.equal(a, b);
  await cache.get('member:a:r1:profile:b:recent', loader);
  assert.equal(requests, 1);
});
test('revisions, viewers, chart ranges, and result pages have independent entries', async () => {
  const cache = createProfileCache();
  let calls = 0;
  for (const key of [
    'a:r1:recent',
    'a:r2:recent',
    'b:r2:recent',
    'b:r2:all',
    'b:r2:page:1',
    'b:r2:page:2',
  ])
    assert.equal(await cache.get(key, async () => ++calls), calls);
  assert.equal(calls, 6);
  cache.clear();
  await cache.get('b:r2:all', async () => ++calls);
  assert.equal(calls, 7);
});
test('failed requests can retry and an old rejected request cannot delete a newer cache entry', async () => {
  const cache = createProfileCache();
  let reject;
  const failed = cache.get(
    'key',
    () =>
      new Promise((_, r) => {
        reject = r;
      }),
  );
  await Promise.resolve();
  cache.clear();
  const fresh = cache.get('key', async () => 42);
  reject(Error('offline'));
  await assert.rejects(() => failed, /offline/);
  assert.equal(await fresh, 42);
  assert.equal(await cache.get('key', async () => 99), 42);
  await assert.rejects(() =>
    cache.get('bad', async () => {
      throw Error('offline');
    }),
  );
  assert.equal(await cache.get('bad', async () => 7), 7);
});
test('least recently used entries are evicted so browsing profiles cannot grow memory indefinitely', async () => {
  const cache = createProfileCache(2);
  await cache.get('a', async () => 1);
  await cache.get('b', async () => 2);
  await cache.get('a', async () => 9);
  await cache.get('c', async () => 3);
  assert.equal(await cache.get('a', async () => 9), 1);
  assert.equal(await cache.get('b', async () => 20), 20);
});
