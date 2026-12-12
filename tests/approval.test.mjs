import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { verifyApproval, waitForApproval } from '../ops/approval.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const env = {
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  GITHUB_REPOSITORY: 'smrik/life-in-rooms', GITHUB_SHA: 'a'.repeat(40),
  GITHUB_RUN_ID: '12345', GITHUB_RUN_ATTEMPT: '1', GH_TOKEN: 'test-token',
  RELEASE_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
};
const now = 1800000000;

function approval(issued = now, repository = env.GITHUB_REPOSITORY) {
  const message = `patrik-web-release-v1\n${repository}\n${env.GITHUB_SHA}\n12345\n1\n${issued}`;
  const signature = sign(null, Buffer.from(message), privateKey).toString('base64');
  return { context: 'patrik-approve/12345/1', state: 'success', description: `${issued}.${signature}` };
}

test('both sites require a fresh Ed25519 signature for this commit and run', () => {
  for (const repository of ['smrik/life-in-rooms', 'smrik/patriksmid.com']) {
    const release = { ...env, GITHUB_REPOSITORY: repository };
    for (const age of [-30, 0, 300]) {
      assert.equal(verifyApproval(approval(now - age, repository), release, now), true);
    }
  }
  for (const age of [-31, 301]) {
    assert.throws(() => verifyApproval(approval(now - age), env, now), /time window/);
  }
  const otherRun = { ...env, GITHUB_RUN_ID: '678' };
  const moved = { ...approval(), context: 'patrik-approve/678/1' };
  assert.throws(() => verifyApproval(moved, otherRun, now), /signature/);
  for (const change of [{ GITHUB_REPOSITORY: 'smrik/patriksmid.com' }, { GITHUB_SHA: 'b'.repeat(40) }]) {
    assert.throws(() => verifyApproval(approval(), { ...env, ...change }, now), /signature/);
  }
});

test('wrong keys, missing approvals, damaged signatures and refused statuses fail closed', () => {
  const otherKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' });
  for (const key of [undefined, 'not a key', otherKey.toString('base64'), env.RELEASE_PUBLIC_KEY + '=']) {
    assert.throws(() => verifyApproval(approval(), { ...env, RELEASE_PUBLIC_KEY: key }, now));
  }
  const valid = approval();
  for (const status of [
    null, { ...valid, context: 'patrik-approve/12345/2' }, { ...valid, state: 'failure' },
    { ...valid, description: valid.description.slice(0, -1) },
    { ...valid, description: valid.description.replace(String(now), String(now - 1)) },
  ]) {
    assert.throws(() => verifyApproval(status, env, now));
  }
});

test('invalid workflow contexts and missing settings stop before any API call', async t => {
  const api = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected GitHub request'));
  for (const change of [
    { GITHUB_ACTIONS: 'false' }, { GITHUB_REPOSITORY: 'another/patriksmid.com' },
    { GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF: 'refs/heads/test' }, { GITHUB_RUN_ATTEMPT: '2' },
    { GITHUB_RUN_ID: '123/1' }, { GITHUB_SHA: 'abc' }, { GH_TOKEN: '' }, { RELEASE_PUBLIC_KEY: '' },
  ]) {
    await assert.rejects(waitForApproval({ ...env, ...change }));
  }
  assert.equal(api.mock.callCount(), 0);
});

test('poll until the matching status arrives, then recheck the main branch', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now * 1000 });
  const statuses = `https://api.github.com/repos/smrik/life-in-rooms/commits/${env.GITHUB_SHA}/statuses?per_page=100`;
  const replies = [[{ ...approval(), context: 'unrelated' }], [approval()], { object: { sha: env.GITHUB_SHA } }];
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    paths.push(url);
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json(replies.shift());
  });
  const waiting = waitForApproval(env);
  await setImmediate();
  t.mock.timers.tick(10000);
  assert.equal(await waiting, true);
  assert.deepEqual(paths, [statuses, statuses, 'https://api.github.com/repos/smrik/life-in-rooms/git/ref/heads/main']);
});

test('a later refusal, a changed main branch or failed GitHub request stops release', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
  const replies = [
    Response.json([{ ...approval(), state: 'failure' }, approval()]),
    Response.json([approval()]), Response.json({ object: { sha: 'b'.repeat(40) } }),
    new Response('unavailable', { status: 503 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => replies.shift());
  await assert.rejects(waitForApproval(env), /does not match/);
  await assert.rejects(waitForApproval(env), /main branch changed/);
  await assert.rejects(waitForApproval(env), /HTTP 503/);
});

test('stop waiting after twelve minutes without approval', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now * 1000 });
  t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const waiting = assert.rejects(waitForApproval(env), /12 minutes/);
  await setImmediate();
  t.mock.timers.tick(12 * 60_000);
  await waiting;
});
