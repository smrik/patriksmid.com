import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { verifyApproval } from './approval.mjs';
import { verifyDeployment } from './verify-deployment.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const workers = {
  'smrik/life-in-rooms': 'life-in-rooms',
  'smrik/patriksmid.com': 'patriksmid-portfolio',
};

function checkBuild(env) {
  assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1', 'A retry needs a new approval.');
  assert.match(env.GITHUB_RUN_ID, /^[1-9]\d*$/);
  assert.match(env.GITHUB_SHA, /^[a-f0-9]{40}$/);
  assert.match(env.CLOUDFLARE_ACCOUNT_ID, /^[a-f0-9]{32}$/);
  assert.ok(env.CLOUDFLARE_API_TOKEN, 'Cloudflare publishing key is missing.');
  const worker = workers[env.GITHUB_REPOSITORY];
  assert.ok(worker, 'Unknown website repository.');
  assert.equal(JSON.parse(readFileSync('wrangler.jsonc', 'utf8')).name, worker);
  assert.equal(JSON.parse(readFileSync('dist/deployment.json', 'utf8')).sha, env.GITHUB_SHA,
    'The tested build must match the approved commit.');
  return worker;
}

function stageVersion(env, worker, message) {
  const directory = mkdtempSync(join(tmpdir(), 'website-version-'));
  const output = join(directory, 'upload.ndjson');
  try {
    // Upload code and assets only. Existing routes and access rules stay in place.
    childProcess.execFileSync('node_modules/.bin/wrangler', [
      'versions', 'upload', '--config', 'wrangler.jsonc', '--name', worker, '--message', message,
    ], { env: { ...env, WRANGLER_OUTPUT_FILE_PATH: output }, stdio: 'inherit', timeout: 180_000 });
    const uploads = readFileSync(output, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(record => record.type === 'version-upload');
    assert.equal(uploads.length, 1, 'Expected one staged Worker version.');
    assert.equal(uploads[0].worker_name, worker);
    assert.match(uploads[0].version_id, uuid);
    return uploads[0].version_id;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function deployments(env, worker) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${worker}/deployments`;
  async function request(body) {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Cloudflare returned HTTP ${response.status}.`);
    const data = await response.json();
    assert.equal(data.success, true, 'Cloudflare did not confirm the request.');
    return data.result;
  }

  async function current(previousId) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const [latest] = (await request()).deployments;
        assert.match(latest.id, uuid);
        assert.notEqual(latest.id, previousId, 'The traffic switch is unconfirmed.');
        assert.equal(latest.versions.length, 1, 'Stop on split traffic.');
        const [{ version_id: version, percentage }] = latest.versions;
        assert.equal(percentage, 100);
        assert.match(version, uuid);
        return { id: latest.id, version, message: latest.annotations?.['workers/message'] };
      } catch (error) {
        if (attempt === 3) throw error;
        await timers.setTimeout(2_000);
      }
    }
  }

  async function switchTo(version, message) {
    try {
      const result = await request({
        strategy: 'percentage',
        versions: [{ version_id: version, percentage: 100 }],
        annotations: { 'workers/message': message },
      });
      assert.match(result.id, uuid);
      return { id: result.id, version, message };
    } catch (error) {
      // The write may have succeeded. Reconcile with GET instead of repeating it.
      console.warn('Checking an unconfirmed traffic switch.', error.message);
      return { version, message };
    }
  }
  return { current, switchTo };
}

function checkOwner(current, expected) {
  const ours = expected.id ? current.id === expected.id : current.message === expected.message;
  assert.ok(ours && current.version === expected.version,
    'Another deployment took over. Check Cloudflare before trying again.');
}

export async function release(env = process.env, verify = verifyDeployment) {
  function report(message) {
    console.log(message);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${message}\n\n`);
  }

  const worker = checkBuild(env);
  const { current, switchTo } = deployments(env, worker);
  const message = `GitHub run ${env.GITHUB_RUN_ID} for ${env.GITHUB_SHA}`;
  let previous, version;
  try {
    previous = await current();
    report(`Previous version of ${worker}: ${previous.version}`);
    version = stageVersion(env, worker, message);
    report(`Staged version: ${version}`);
    assert.notEqual(version, previous.version);
    checkOwner(await current(), previous);
  } catch (error) {
    report('Stopped before switching traffic.');
    throw error;
  }

  const candidate = await switchTo(version, message);
  try {
    const active = await current(previous.id);
    checkOwner(active, candidate);
    candidate.id = active.id;
    await verify(env.GITHUB_SHA);
    checkOwner(await current(), candidate);
  } catch (error) {
    try {
      const active = await current();
      if (active.id === previous.id) {
        report('The previous deployment is still active.');
      } else {
        checkOwner(active, candidate);
        const rollback = await switchTo(previous.version, `Restore after ${message}`);
        checkOwner(await current(active.id), rollback);
        report(`Live check failed. Cloudflare restored ${previous.version}.`);
      }
    } catch (recoveryError) {
      report('Recovery needs review. Check the active version in Cloudflare.');
      throw new AggregateError([error, recoveryError], 'Could not confirm a safe rollback.');
    }
    throw error;
  }
  report(`Live check passed for ${env.GITHUB_SHA}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyApproval({
    context: `patrik-approve/${process.env.GITHUB_RUN_ID}/1`,
    state: 'success',
    description: process.env.RELEASE_APPROVAL,
  });
  await release();
}
