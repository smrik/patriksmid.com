import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import timers from 'node:timers/promises';
import { release } from '../ops/release.mjs';

const sha = 'a'.repeat(40);
const previous = randomUUID();
const candidate = randomUUID();

function fixture(t) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'release-test-'));
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  mkdirSync('dist');
  writeFileSync('dist/deployment.json', JSON.stringify({ sha }));
  const worker = 'life-in-rooms';
  writeFileSync('wrangler.jsonc', JSON.stringify({ name: worker }));
  const env = {
    GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'smrik/life-in-rooms',
    GITHUB_SHA: sha, GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    CLOUDFLARE_API_TOKEN: 'test-key', CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32),
  };
  const state = {
    env, writes: [], reads: 0,
    live: { id: randomUUID(), versions: [{ version_id: previous, percentage: 100 }] },
    upload: { type: 'version-upload', worker_name: worker, version_id: candidate },
    summary: () => readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'),
  };
  t.mock.method(timers, 'setTimeout', async () => {});
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    assert.equal(file, 'node_modules/.bin/wrangler');
    assert.deepEqual(args.slice(0, 2), ['versions', 'upload']);
    assert.ok(options.timeout > 0);
    writeFileSync(options.env.WRANGLER_OUTPUT_FILE_PATH,
      '{"type":"wrangler-session"}\n' + JSON.stringify(state.upload) + '\n');
    state.afterUpload?.();
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${worker}/deployments`);
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (options.method === 'GET') {
      state.reads++;
      return Response.json({ success: true, result: { deployments: [state.live] } });
    }
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    assert.equal(body.strategy, 'percentage');
    assert.equal(body.versions.length, 1);
    assert.equal(body.versions[0].percentage, 100);
    const version = body.versions[0].version_id;
    state.writes.push(version);
    if (state.refuse === version) return new Response(null, { status: 403 });
    state.live = { id: randomUUID(), ...body };
    if (state.loseResponse) throw new Error('Connection closed after Cloudflare applied the change.');
    return Response.json({ success: true, result: state.live });
  });
  return state;
}

test('only an initial main release with the matching build reaches Cloudflare', async t => {
  const state = fixture(t);
  for (const change of [
    { GITHUB_ACTIONS: '' }, { GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF: 'refs/heads/feature' },
    { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_SHA: 'b'.repeat(40) }, { GITHUB_REPOSITORY: 'smrik/patriksmid.com' },
    { CLOUDFLARE_API_TOKEN: '' }, { CLOUDFLARE_ACCOUNT_ID: '' },
  ]) {
    await assert.rejects(release({ ...state.env, ...change }));
  }
  assert.equal(state.reads, 0);
  assert.deepEqual(state.writes, []);
});

test('the checked commit goes live and the summary contains both version IDs', async t => {
  const state = fixture(t);
  const verify = t.mock.fn(async commit => assert.equal(commit, sha));
  await release(state.env, verify);
  assert.equal(verify.mock.callCount(), 1);
  assert.deepEqual(state.writes, [candidate]);
  for (const id of [previous, candidate, sha]) assert.ok(state.summary().includes(id));
  assert.match(state.summary(), /Live check passed/);
});

test('split traffic, a bad upload or a concurrent release prevent promotion', async t => {
  const state = fixture(t);
  state.live.versions.push({ version_id: randomUUID(), percentage: 10 });
  await assert.rejects(release(state.env), /split traffic/);
  state.live.versions.pop();
  state.upload.worker_name = 'unrelated-worker';
  await assert.rejects(release(state.env), /unrelated-worker/);
  state.upload.worker_name = 'life-in-rooms';
  state.afterUpload = () => { state.live.id = randomUUID(); };
  await assert.rejects(release(state.env), /Another deployment/);
  assert.deepEqual(state.writes, []);
  assert.match(state.summary(), /Stopped before switching traffic/);
});

test('a failed live check restores the saved version even if both POST replies were lost', async t => {
  const state = fixture(t);
  state.loseResponse = true;
  await assert.rejects(release(state.env, async () => { throw new Error('Wrong receipt'); }), /Wrong receipt/);
  assert.deepEqual(state.writes, [candidate, previous]);
  assert.match(state.summary(), /Cloudflare restored/);
});

test('a separate deployment of the same version blocks automatic rollback', async t => {
  const state = fixture(t);
  await assert.rejects(release(state.env, async () => {
    state.live.id = randomUUID();
    throw new Error('Wrong receipt');
  }), /Could not confirm a safe rollback/);
  assert.deepEqual(state.writes, [candidate]);
  assert.match(state.summary(), /Recovery needs review/);
});

test('a rejected promotion leaves the previous version active', async t => {
  const state = fixture(t);
  state.refuse = candidate;
  await assert.rejects(release(state.env), /switch is unconfirmed/);
  assert.deepEqual(state.writes, [candidate]);
  assert.match(state.summary(), /previous deployment is still active/);
});

test('a rejected rollback never reports recovery', async t => {
  const state = fixture(t);
  state.refuse = previous;
  await assert.rejects(release(state.env, async () => { throw new Error('Wrong receipt'); }),
    /Could not confirm a safe rollback/);
  assert.deepEqual(state.writes, [candidate, previous]);
  assert.match(state.summary(), /Recovery needs review/);
  assert.doesNotMatch(state.summary(), /Cloudflare restored/);
});
