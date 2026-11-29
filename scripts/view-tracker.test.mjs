// Unit tests for src/lib/view-counter.ts and src/components/ViewTracker.
// The TypeScript sources are transpiled with the `typescript` compiler and
// executed inside a vm sandbox with mocked fetch/sessionStorage/navigator,
// so no real network or Supabase access happens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COUNTER_PATH = 'src/lib/view-counter.ts';
const TRACKER_PATH = 'src/components/ViewTracker/ViewTracker.tsx';
const PAGE_PATH = 'src/app/(blog)/posts/[slug]/page.tsx';

const counterSrc = readFileSync(path.join(ROOT, COUNTER_PATH), 'utf8');
const trackerSrc = readFileSync(path.join(ROOT, TRACKER_PATH), 'utf8');
const pageSrc = readFileSync(path.join(ROOT, PAGE_PATH), 'utf8');

const UUID = 'a1b2c3d4-e5f6-7890-abcd-ef0123456789';
const NUM_ID = 42;
const SUPABASE_URL = 'https://example.supabase.co';
const JWT_KEY =
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c';

function transpile(source, { jsx = false } = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2019,
      ...(jsx ? { jsx: ts.JsxEmit.ReactJSX } : {}),
    },
  });
  return outputText;
}

function res(status, bodyText) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => bodyText,
  };
}

/**
 * Creates an isolated vm context with both modules loaded. Fetch is mocked per
 * test via setFetch(); until then any fetch call throws, so unexpected network
 * access fails the test loudly.
 */
function createHarness({
  env = {
    NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: JWT_KEY,
  },
  userAgent,
} = {}) {
  const calls = [];
  const storage = new Map();
  const state = { setItemCalls: 0, fetchImpl: null };

  const sessionStorageMock = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => {
      state.setItemCalls += 1;
      storage.set(key, String(value));
    },
    removeItem: key => storage.delete(key),
    clear: () => storage.clear(),
  };

  const sandbox = {
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: (url, init = {}) => {
      const call = {
        method: init.method || 'GET',
        url: String(url),
        headers: init.headers || {},
        body: init.body,
        cache: init.cache,
        signal: init.signal,
      };
      calls.push(call);
      if (!state.fetchImpl) throw new Error('unexpected fetch: ' + call.url);
      return state.fetchImpl(call);
    },
    sessionStorage: sessionStorageMock,
    process: { env: { ...env } },
    console,
  };
  if (userAgent !== undefined) sandbox.navigator = { userAgent };

  const context = vm.createContext(sandbox);

  function load(source, { jsx = false } = {}) {
    const mod = { exports: {} };
    const run = new vm.Script(
      '(function (exports, require, module, __filename, __dirname) {\n' +
        transpile(source, { jsx }) +
        '\n})',
    ).runInContext(context);
    run(
      mod.exports,
      spec => {
        if (spec === '@/lib/view-counter') return counter;
        if (spec === 'react') return { useEffect: fn => fn() };
        if (spec === 'react/jsx-runtime') {
          return { jsx: () => null, jsxs: () => null, Fragment: '{}' };
        }
        throw new Error('unexpected require: ' + spec);
      },
      mod,
      'module.js',
      '',
    );
    return mod.exports;
  }

  const counter = load(counterSrc);
  const tracker = load(trackerSrc, { jsx: true }).default;

  return {
    counter,
    tracker,
    calls,
    storage,
    state,
    setFetch: impl => {
      state.fetchImpl = impl;
    },
  };
}

/** Wraps a fetch mock so every response settles on a later tick. */
function withDelay(impl) {
  return async call => {
    await new Promise(resolve => setTimeout(resolve, 4));
    return impl(call);
  };
}

/** Shared-DB mock: atomic-style RPC is missing, CAS GET/PATCH against db.views. */
function dbFetch(db, { rpc = 404, patchAlwaysEmpty = false } = {}) {
  return call => {
    const { method, url, body } = call;
    if (url.endsWith('/rpc/increment_post_views')) {
      if (rpc === 404) {
        return res(
          404,
          JSON.stringify({ code: 'PGRST202', message: 'not found' }),
        );
      }
      return res(rpc.status, rpc.body);
    }
    if (method === 'GET') {
      return res(200, JSON.stringify([{ views: db.views }]));
    }
    if (method === 'PATCH') {
      const isNull = url.includes('views=is.null');
      const eq = url.match(/views=eq\.([^&]+)/);
      const expected = isNull ? null : Number(decodeURIComponent(eq[1]));
      const matches = isNull ? db.views == null : db.views === expected;
      if (!matches || patchAlwaysEmpty) return res(200, '[]');
      db.views = JSON.parse(body).views;
      return res(200, JSON.stringify([{ views: db.views }]));
    }
    return res(500, '{}');
  };
}

test('(a) UUID + RPC 200 true → 성공, sessionStorage 기록, 이후/동시 호출 1회', async () => {
  const h = createHarness();
  h.setFetch(async call => {
    assert.equal(call.method, 'POST');
    assert.equal(call.url, `${SUPABASE_URL}/rest/v1/rpc/increment_post_views`);
    assert.equal(call.headers.apikey, JWT_KEY);
    assert.equal(call.headers.Authorization, `Bearer ${JWT_KEY}`);
    assert.deepEqual(JSON.parse(call.body), { post_id: UUID });
    return res(200, 'true');
  });

  assert.equal(await h.counter.incrementPostViews(UUID), true);
  assert.equal(h.storage.get(`viewed_post_${UUID}`), '1');
  assert.equal(h.calls.length, 1);
  assert.equal(h.state.setItemCalls, 1);

  // 이후 호출: 세션 마커로 차단 → 추가 전송 없음
  assert.equal(await h.counter.incrementPostViews(UUID), false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.state.setItemCalls, 1);

  // 동시 호출: in-flight pending으로 차단 → 추가 전송 없음
  const h2 = createHarness();
  let releaseRpc;
  h2.setFetch(
    () =>
      new Promise(resolve => {
        releaseRpc = () => resolve(res(200, 'true'));
      }),
  );
  const inflight = h2.counter.incrementPostViews(UUID);
  assert.equal(await h2.counter.incrementPostViews(UUID), false);
  assert.equal(h2.calls.length, 1);
  releaseRpc();
  assert.equal(await inflight, true);
  assert.equal(h2.storage.get(`viewed_post_${UUID}`), '1');
  assert.equal(h2.calls.length, 1);
});

test('(a-auth) non-JWT key는 Authorization 헤더 없음', async () => {
  const h = createHarness({
    env: {
      NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'plain-anon-key-123',
    },
  });
  h.setFetch(async call => {
    assert.equal(call.headers.apikey, 'plain-anon-key-123');
    assert.equal('Authorization' in call.headers, false);
    return res(200, 'true');
  });
  assert.equal(await h.counter.incrementPostViews(NUM_ID), true);
});

test('(a-strictmode) ViewTracker 2회 연속 마운트 → 1회만 전송', async () => {
  const h = createHarness();
  let releaseRpc;
  h.setFetch(
    () =>
      new Promise(resolve => {
        releaseRpc = () => resolve(res(200, 'true'));
      }),
  );

  // StrictMode의 이중 마운트를 컴포넌트 2회 연속 호출로 시뮬레이션
  h.tracker({ postId: NUM_ID });
  h.tracker({ postId: NUM_ID });

  assert.equal(h.calls.length, 1);
  releaseRpc();
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(h.storage.get(`viewed_post_${NUM_ID}`), '1');
  assert.equal(h.state.setItemCalls, 1);
  assert.equal(h.calls.length, 1);
});

test('(b) RPC 404/PGRST202 → CAS: views=5를 eq.5 PATCH return=representation으로 6으로 증가', async () => {
  for (const rpc of [
    {
      status: 404,
      body: JSON.stringify({ code: 'PGRST202', message: 'not found' }),
    },
    {
      status: 200,
      body: JSON.stringify({ code: 'PGRST202', message: 'not found' }),
    },
  ]) {
    const db = { views: 5 };
    const h = createHarness();
    h.setFetch(withDelay(dbFetch(db, { rpc })));

    assert.equal(await h.counter.incrementPostViews(UUID), true);
    assert.equal(db.views, 6);
    assert.equal(h.storage.get(`viewed_post_${UUID}`), '1');

    const gets = h.calls.filter(c => c.method === 'GET');
    const patches = h.calls.filter(c => c.method === 'PATCH');
    assert.equal(gets.length, 1);
    assert.equal(
      gets[0].url,
      `${SUPABASE_URL}/rest/v1/posts?id=eq.${encodeURIComponent(UUID)}&is_visible=eq.true&select=views`,
    );
    assert.equal(gets[0].cache, 'no-store');
    assert.equal(patches.length, 1);
    assert.equal(
      patches[0].url,
      `${SUPABASE_URL}/rest/v1/posts?id=eq.${encodeURIComponent(UUID)}&is_visible=eq.true&views=eq.5`,
    );
    assert.equal(patches[0].headers.Prefer, 'return=representation');
    assert.deepEqual(JSON.parse(patches[0].body), { views: 6 });
  }
});

test('(b-null) views:null → views=is.null 필터로 {views:1} PATCH', async () => {
  const db = { views: null };
  const h = createHarness();
  h.setFetch(withDelay(dbFetch(db)));

  assert.equal(await h.counter.incrementPostViews(NUM_ID), true);
  assert.equal(db.views, 1);
  assert.equal(h.storage.get(`viewed_post_${NUM_ID}`), '1');

  const patch = h.calls.find(c => c.method === 'PATCH');
  assert.equal(
    patch.url,
    `${SUPABASE_URL}/rest/v1/posts?id=eq.${encodeURIComponent(String(NUM_ID))}&is_visible=eq.true&views=is.null`,
  );
  assert.deepEqual(JSON.parse(patch.body), { views: 1 });
});

test('(b-cas) 독립 컨텍스트 2개 동시 호출 → CAS 충돌 후 재시도, 최종 db.views===2', async () => {
  const db = { views: 0 };
  const h1 = createHarness();
  const h2 = createHarness();
  h1.setFetch(withDelay(dbFetch(db)));
  h2.setFetch(withDelay(dbFetch(db)));

  const [r1, r2] = await Promise.all([
    h1.counter.incrementPostViews(NUM_ID),
    h2.counter.incrementPostViews(NUM_ID),
  ]);

  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(db.views, 2);

  // 2번째 컨텍스트는 []를 받고 재조회 → GET 2회, PATCH 2회
  assert.equal(h1.calls.filter(c => c.method === 'GET').length, 1);
  assert.equal(h2.calls.filter(c => c.method === 'GET').length, 2);
  const h2Patches = h2.calls.filter(c => c.method === 'PATCH');
  assert.equal(h2Patches.length, 2);
  assert.ok(h2Patches[0].url.endsWith('&views=eq.0'));
  assert.ok(h2Patches[1].url.endsWith('&views=eq.1'));
  for (const h of [h1, h2]) {
    assert.equal(h.storage.get(`viewed_post_${NUM_ID}`), '1');
  }
});

test('(b-exhaust) PATCH가 5회 연속 [] → 5회 시도 후 false·미기록', async () => {
  const db = { views: 5 };
  const h = createHarness();
  h.setFetch(withDelay(dbFetch(db, { patchAlwaysEmpty: true })));

  assert.equal(await h.counter.incrementPostViews(UUID), false);
  assert.equal(db.views, 5);
  assert.equal(h.calls.filter(c => c.method === 'GET').length, 5);
  assert.equal(h.calls.filter(c => c.method === 'PATCH').length, 5);
  assert.equal(h.storage.has(`viewed_post_${UUID}`), false);
  assert.equal(h.state.setItemCalls, 0);
});

test('(c-1) CAS GET이 빈 배열 → false·PATCH 없음·미기록', async () => {
  const h = createHarness();
  h.setFetch(
    withDelay(call => {
      if (call.url.endsWith('/rpc/increment_post_views')) {
        return res(404, JSON.stringify({ code: 'PGRST202' }));
      }
      return res(200, '[]');
    }),
  );

  assert.equal(await h.counter.incrementPostViews(NUM_ID), false);
  assert.equal(h.calls.filter(c => c.method === 'PATCH').length, 0);
  assert.equal(h.storage.has(`viewed_post_${NUM_ID}`), false);
  assert.equal(h.state.setItemCalls, 0);
});

test('(c-2) GET 500 / PATCH 500 → false·미기록', async () => {
  // GET 500
  const h1 = createHarness();
  h1.setFetch(
    withDelay(call => {
      if (call.url.endsWith('/rpc/increment_post_views')) {
        return res(404, JSON.stringify({ code: 'PGRST202' }));
      }
      return res(500, 'server error');
    }),
  );
  assert.equal(await h1.counter.incrementPostViews(NUM_ID), false);
  assert.equal(h1.calls.filter(c => c.method === 'PATCH').length, 0);
  assert.equal(h1.storage.has(`viewed_post_${NUM_ID}`), false);
  assert.equal(h1.state.setItemCalls, 0);

  // PATCH 500
  const h2 = createHarness();
  h2.setFetch(
    withDelay(call => {
      if (call.url.endsWith('/rpc/increment_post_views')) {
        return res(404, JSON.stringify({ code: 'PGRST202' }));
      }
      if (call.method === 'GET')
        return res(200, JSON.stringify([{ views: 3 }]));
      return res(500, 'server error');
    }),
  );
  assert.equal(await h2.counter.incrementPostViews(NUM_ID), false);
  assert.equal(h2.calls.filter(c => c.method === 'PATCH').length, 1);
  assert.equal(h2.storage.has(`viewed_post_${NUM_ID}`), false);
  assert.equal(h2.state.setItemCalls, 0);
});

test('(d) Googlebot UA → 차단, fetch 호출 없음', async () => {
  const h = createHarness({
    userAgent:
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  });
  assert.equal(await h.counter.incrementPostViews(NUM_ID), false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.storage.has(`viewed_post_${NUM_ID}`), false);
});

test('(e) 잘못된 ID 차단 + page.tsx ViewTracker 배선 확인', async () => {
  const h = createHarness();
  for (const bad of ['', 'NaN', '-1', 0]) {
    assert.equal(
      await h.counter.incrementPostViews(bad),
      false,
      `id=${JSON.stringify(bad)}`,
    );
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.state.setItemCalls, 0);

  assert.match(pageSrc, /<ViewTracker postId=\{post\.id\} \/>/);
});

// Regression (Luna r1 P2): hung requests must resolve via the AbortController
// timeout — return false, leave sessionStorage untouched, release
// pendingViewIds — so the same id can be counted again afterwards.
test('(f-timeout) 요청이 timeoutMs 초과 hang → abort로 false·미기록·pending 해제, 재호출 성공', async () => {
  // RPC 경로: RPC POST가 hang → abort.
  // CAS 경로: RPC 404 직후 CAS GET이 hang → abort.
  for (const casRecovery of [false, true]) {
    const db = { views: 5 };
    const h = createHarness();
    let hang = true; // abort 확인 후 정상 응답으로 전환
    h.setFetch(call => {
      if (hang && (!casRecovery || call.method === 'GET')) {
        return new Promise((_, reject) => {
          call.signal.addEventListener('abort', () =>
            reject(call.signal.reason),
          );
        });
      }
      return dbFetch(db, {
        rpc: casRecovery ? 404 : { status: 200, body: 'true' },
      })(call);
    });

    // 첫 호출: timeoutMs(20ms) 경과 후 abort → false, sessionStorage 미기록
    const started = Date.now();
    assert.equal(
      await h.counter.incrementPostViews(UUID, { timeoutMs: 20 }),
      false,
      casRecovery ? 'CAS hang' : 'RPC hang',
    );
    assert.ok(Date.now() - started >= 20, 'abort는 timeoutMs 경과 후 발생');
    assert.ok(h.calls[0].signal, 'fetch에 AbortSignal 전달');
    assert.equal(h.state.setItemCalls, 0);
    assert.equal(h.storage.has(`viewed_post_${UUID}`), false);
    assert.equal(h.calls.length, casRecovery ? 2 : 1);

    // pendingViewIds가 해제되어 같은 UUID 재호출이 정상 처리됨
    hang = false;
    assert.equal(
      await h.counter.incrementPostViews(UUID, { timeoutMs: 20 }),
      true,
    );
    assert.equal(h.storage.get(`viewed_post_${UUID}`), '1');
    assert.equal(h.state.setItemCalls, 1);
    if (casRecovery) {
      assert.equal(db.views, 6);
      assert.equal(h.calls.filter(c => c.method === 'PATCH').length, 1);
    } else {
      assert.equal(db.views, 5, 'RPC 경로는 db를 거치지 않음');
      assert.equal(h.calls.length, 2);
    }
  }
});

// Regression: the timeout must also cover res.text(). A response whose body
// read never settles and ignores AbortSignal (as some mocks/runtimes do) must
// still resolve to false after timeoutMs with the same guarantees: sessionStorage
// untouched, pendingViewIds released, and the same id countable again.
test('(f-timeout-body) res.text()가 영구 pending → timeoutMs 후 false·미기록·pending 해제, 재호출 성공', async () => {
  // fetch는 즉시 ok 응답을 주지만 text()는 영구 pending(AbortSignal 무시)
  const HANGING_RES = () => ({
    ok: true,
    status: 200,
    text: () => new Promise(() => {}),
  });

  // hang 위치: RPC POST 본문 / CAS GET 본문 / CAS PATCH 본문
  for (const stage of ['rpc', 'cas-get', 'cas-patch']) {
    const db = { views: 5 };
    const h = createHarness();
    let hang = true; // abort 확인 후 정상 응답으로 전환
    h.setFetch(call => {
      const callStage = call.url.endsWith('/rpc/increment_post_views')
        ? 'rpc'
        : call.method === 'GET'
          ? 'cas-get'
          : 'cas-patch';
      if (hang && callStage === stage) return HANGING_RES();
      return dbFetch(db, { rpc: 404 })(call);
    });

    // 첫 호출: timeoutMs(20ms) 경과 후 abort → false, sessionStorage 미기록
    const started = Date.now();
    assert.equal(
      await h.counter.incrementPostViews(UUID, { timeoutMs: 20 }),
      false,
      `${stage} 본문 hang`,
    );
    assert.ok(Date.now() - started >= 20, 'abort는 timeoutMs 경과 후 발생');
    assert.equal(h.state.setItemCalls, 0);
    assert.equal(h.storage.has(`viewed_post_${UUID}`), false);

    // pendingViewIds가 해제되어 같은 UUID 재호출이 정상 처리됨 (CAS 경로)
    hang = false;
    assert.equal(
      await h.counter.incrementPostViews(UUID, { timeoutMs: 20 }),
      true,
    );
    assert.equal(h.storage.get(`viewed_post_${UUID}`), '1');
    assert.equal(h.state.setItemCalls, 1);
    assert.equal(db.views, 6);
    // cas-patch hang 때 첫 호출의 PATCH가 기록되어 재호출 포함 총 2회
    assert.equal(
      h.calls.filter(c => c.method === 'PATCH').length,
      stage === 'cas-patch' ? 2 : 1,
    );
  }
});
