import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { verifyDeployment } from '../ops/verify-deployment.mjs';

const sha = 'a'.repeat(40);
const login = 'https://wild-wood-1d53.cloudflareaccess.com/cdn-cgi/access/login/patriksmid.com';
const vim = 'https://vim.patriksmid.com/';

test('live verification retries stale, broken, failed, and unavailable receipts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const responses = [
    new Response(JSON.stringify({ sha: 'b'.repeat(40) })),
    new Response('not JSON'),
    new Response(JSON.stringify({ sha }), { status: 503 }),
    new Error('network unavailable'),
    new Response(JSON.stringify({ sha })),
  ];
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'https://patriksmid.com');
    assert.equal(new URL(url).searchParams.get('sha'), sha);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers['Cache-Control'], 'no-cache');
    assert.ok(options.signal instanceof AbortSignal);
    const response = responses[attempts++];
    if (response instanceof Error) throw response;
    return response;
  });
  const verified = verifyDeployment(sha);
  for (let retry = 0; retry < 4; retry++) {
    await setImmediate();
    t.mock.timers.tick(5000);
  }
  await verified;
  assert.equal(attempts, 5);
});

test('a protected portfolio requires its own Access login and matching revision on the Keydojo redirect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const responses = [
    Response.redirect('https://unrelated.cloudflareaccess.com/cdn-cgi/access/login/patriksmid.com'),
    Response.redirect(login + '.invalid'),
    Response.redirect(login),
    new Response(null, { status: 303, headers: { Location: 'https://wrong.example/', 'X-Deployment-SHA': sha } }),
    Response.redirect(login),
    new Response(null, { status: 302, headers: { Location: vim, 'X-Deployment-SHA': sha } }),
    Response.redirect(login),
    Response.redirect(vim, 303),
    Response.redirect(login),
    new Response(null, { status: 303, headers: { Location: vim, 'X-Deployment-SHA': 'b'.repeat(40) } }),
    Response.redirect(login + '?request=private'),
    new Response(null, { status: 303, headers: { Location: vim, 'X-Deployment-SHA': sha } }),
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, options.method ?? 'GET', options.redirect]);
    return responses.shift();
  });
  const verified = verifyDeployment(sha);
  for (let retry = 0; retry < 6; retry++) {
    await setImmediate();
    t.mock.timers.tick(5000);
  }
  await verified;
  assert.equal(responses.length, 0);
  const expected = [];
  for (let attempt = 1; attempt <= 7; attempt++) {
    const query = `sha=${sha}&attempt=${attempt}`;
    expected.push([`https://patriksmid.com/deployment.json?${query}`, 'GET', 'manual']);
    if (attempt > 2) expected.push([`https://keydojo.patriksmid.com/?${query}`, 'HEAD', 'manual']);
  }
  assert.deepEqual(requests, expected);
});

test('live verification fails after twelve attempts without a matching receipt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ sha: 'b'.repeat(40) })));
  const rejected = assert.rejects(verifyDeployment(sha), /The live site did not confirm/);
  for (let retry = 0; retry < 11; retry++) {
    await setImmediate();
    t.mock.timers.tick(5000);
  }
  await rejected;
  assert.equal(fetch.mock.callCount(), 12);
});

test('live verification rejects a missing commit before contacting the site', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('must not fetch'));
  await assert.rejects(verifyDeployment(), /GITHUB_SHA must be a full commit SHA/);
  assert.equal(fetch.mock.callCount(), 0);
});
