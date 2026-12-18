import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

test('profiles load and cache on demand; chart ranges, result pages, revisions, visibility, and identity behave correctly', async () => {
  const dir = await mkdtemp(
    join(fileURLToPath(new URL('../', import.meta.url)), '.ui-test-'),
  );
  const dom = new JSDOM('<div id="root"></div>', {
    url: 'https://example.test/',
    pretendToBeVisual: true,
  });
  const originalGlobals = new Map();
  for (const key of [
    'window',
    'document',
    'HTMLElement',
    'FormData',
    'Event',
    'MouseEvent',
    'localStorage',
    'Node',
    'navigator',
    'IS_REACT_ACT_ENVIRONMENT',
  ])
    originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of [
    'window',
    'document',
    'HTMLElement',
    'FormData',
    'Event',
    'MouseEvent',
    'localStorage',
    'Node',
  ])
    globalThis[key] = dom.window[key];
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    get: () => visibility,
    configurable: true,
  });
  const intervals = new Map(),
    nativeInterval = globalThis.setInterval,
    nativeClear = globalThis.clearInterval;
  let intervalId = 0;
  globalThis.setInterval = (fn) => {
    intervals.set(++intervalId, fn);
    return intervalId;
  };
  globalThis.clearInterval = (id) => intervals.delete(id);
  let root;
  try {
    for (const file of [
      'App',
      'PinEditor',
      'RatingChart',
      'MatchActionMenu',
      'MatchHistory',
      'PlayerProfile',
      'profileCache',
      'usePageVisibility',
      'Dashboard',
      'PlayerPicker',
      'EditResultDialog',
    ]) {
      const extension = ['profileCache', 'usePageVisibility'].includes(file)
        ? 'ts'
        : 'tsx';
      let s = await readFile(
        new URL(`../src/${file}.${extension}`, import.meta.url),
        'utf8',
      );
      for (const dependency of [
        'backend',
        'PinEditor',
        'RatingChart',
        'MatchActionMenu',
        'MatchHistory',
        'PlayerProfile',
        'profileCache',
        'usePageVisibility',
        'Dashboard',
        'PlayerPicker',
        'EditResultDialog',
      ])
        s = s.replaceAll(`'./${dependency}'`, `'./${dependency}.mjs'`);
      s = s.replaceAll('import.meta.env.BASE_URL', "'/'");
      await writeFile(
        join(dir, file + '.mjs'),
        ts.transpileModule(s, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
          },
        }).outputText,
      );
    }
    await writeFile(
      join(dir, 'backend.mjs'),
      await readFile(
        new URL('./fixtures/lazy-backend.mjs', import.meta.url),
        'utf8',
      ),
    );
    const React = await import('react'),
      { createRoot } = await import('react-dom/client'),
      { default: App } = await import(pathToFileURL(join(dir, 'App.mjs'))),
      backend = await import(pathToFileURL(join(dir, 'backend.mjs')));
    root = createRoot(document.getElementById('root'));
    const act = React.act,
      click = async (el) => {
        assert.ok(el);
        await act(async () =>
          el.dispatchEvent(new MouseEvent('click', { bubbles: true })),
        );
      },
      button = (label) =>
        Array.from(document.querySelectorAll('button')).find(
          (b) => b.textContent.trim() === label,
        ),
      bob = () =>
        Array.from(document.querySelectorAll('tbody tr')).find((r) =>
          r.textContent.includes('Bob Example'),
        ),
      close = () => click(document.querySelector('[aria-label="Close"]'));
    const tick = async () => {
      const callbacks = [...intervals.values()];
      await act(async () => {
        for (const fn of callbacks) fn();
      });
    };
    await act(async () => root.render(React.createElement(App)));
    assert.equal(backend.calls.summary, 1);
    assert.equal(backend.calls.profiles.length, 0);
    assert.equal(backend.calls.results.length, 0);
    assert.equal(intervals.size, 1);
    await click(bob());
    assert.equal(backend.calls.profiles.length, 1);
    assert.equal(backend.calls.profiles[0].range, 'recent');
    assert.equal(document.querySelectorAll('.rating-chart circle').length, 51);
    assert.match(
      document.querySelector('.rating-chart').textContent,
      /game 13 at 1,013/,
    );
    assert.match(
      document.querySelector('.your-matchup').textContent,
      /40 – 23/,
    );
    assert.equal(document.querySelectorAll('.profile-result').length, 10);
    assert.equal(backend.calls.results.length, 0);
    await click(
      document.querySelector(
        '[aria-label="Player result pages"] button:last-child',
      ),
    );
    assert.equal(backend.calls.results.length, 1);
    assert.equal(backend.calls.results[0].page, 2);
    assert.equal(backend.calls.profiles.length, 1);
    await click(
      document.querySelector(
        '[aria-label="Player result pages"] button:first-child',
      ),
    );
    assert.equal(backend.calls.results.length, 1);
    await click(button('All time'));
    assert.equal(backend.calls.profiles.length, 2);
    assert.equal(document.querySelectorAll('.rating-chart circle').length, 64);
    assert.match(
      document.querySelector('.rating-chart').textContent,
      /Starting Elo: 1,000/,
    );
    await click(button('Last 50 games'));
    assert.equal(backend.calls.profiles.length, 2);
    await close();
    await click(bob());
    assert.equal(backend.calls.profiles.length, 2);
    await click(
      document.querySelector(
        '[aria-label="Player result pages"] button:last-child',
      ),
    );
    assert.equal(backend.calls.results.length, 1);
    backend.advanceRevision();
    await tick();
    assert.equal(backend.calls.profiles.length, 3);
    assert.equal(backend.calls.results.length, 2);
    assert.equal(backend.calls.results.at(-1).revision, 2);
    assert.match(
      document.querySelector('.rating-chart').textContent,
      /game 12/,
    );
    const oldCallbacks = [...intervals.values()],
      before = {
        summary: backend.calls.summary,
        profiles: backend.calls.profiles.length,
      };
    visibility = 'hidden';
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    assert.equal(intervals.size, 0);
    await act(async () => {
      for (const fn of oldCallbacks) fn();
    });
    await click(button('All time'));
    assert.equal(backend.calls.summary, before.summary);
    assert.equal(backend.calls.profiles.length, before.profiles);
    visibility = 'visible';
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    assert.equal(intervals.size, 1);
    assert.equal(backend.calls.summary, before.summary + 1);
    assert.equal(backend.calls.profiles.length, before.profiles + 1);
    await close();
    await click(button('Matches'));
    assert.equal(backend.calls.history, 1);
    await tick();
    assert.equal(backend.calls.history, 1);
    visibility = 'hidden';
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    const historyCalls = backend.calls.history;
    visibility = 'visible';
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    assert.equal(backend.calls.history, historyCalls + 1);
    await click(button('Leaderboard'));
    await click(button('Sign out'));
    assert.equal(intervals.size, 0);
    document.querySelector('[name="firstName"]').value = 'Alice';
    document.querySelector('[name="lastName"]').value = 'Example';
    await act(async () =>
      document
        .querySelector('form')
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    document.querySelector('[name="pin"]').value = '123456';
    await act(async () =>
      document
        .querySelector('form')
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    const count = backend.calls.profiles.length;
    await click(bob());
    assert.equal(backend.calls.profiles.length, count + 1);
    await close();
    backend.advanceRevision();
    await tick();
    const release = backend.deferNextProfile();
    await click(bob());
    assert.match(document.body.textContent, /Loading player history/);
    await close();
    await click(document.querySelector('.identity-button'));
    assert.equal(
      document.querySelector('[aria-label="Player profile"] h2').textContent,
      'Alice Example',
    );
    await act(async () => release());
    assert.equal(
      document.querySelector('[aria-label="Player profile"] h2').textContent,
      'Alice Example',
    );
    assert.ok(document.querySelector('.profile-pin'));
    await click(button('Change PIN'));
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
    assert.ok(document.querySelector('[aria-label="Change PIN"]'));
  } finally {
    if (root) {
      const { act } = await import('react');
      await act(async () => root.unmount());
    }
    globalThis.setInterval = nativeInterval;
    globalThis.clearInterval = nativeClear;
    dom.window.close();
    for (const [key, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    await rm(dir, { recursive: true, force: true });
  }
});
