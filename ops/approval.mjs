import { appendFileSync } from 'node:fs';
import { createPublicKey, verify } from 'node:crypto';
import timers from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

function releaseContext(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      !['smrik/life-in-rooms', 'smrik/patriksmid.com'].includes(env.GITHUB_REPOSITORY) ||
      !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? '') || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '')) {
    throw new Error('Approval requires a new manual release on main for a supported site.');
  }
  return `patrik-approve/${env.GITHUB_RUN_ID}/1`;
}

function publicKey(encoded) {
  if (!encoded) throw new Error('Set RELEASE_PUBLIC_KEY before requesting approval.');
  const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519' ||
      key.export({ format: 'der', type: 'spki' }).toString('base64') !== encoded) {
    throw new Error('Expected an Ed25519 public key in base64 SPKI format.');
  }
  return key;
}

export function verifyApproval(status, env = process.env, now = Math.floor(Date.now() / 1000)) {
  if (status?.context !== releaseContext(env) || status.state !== 'success') {
    throw new Error('The approval does not match this release.');
  }
  const match = /^([1-9][0-9]{0,11})\.([A-Za-z0-9+/]{86}==)$/.exec(status.description);
  if (!match) throw new Error('Invalid approval format.');
  const [, issued, encoded] = match;
  const age = now - Number(issued);
  if (age < -30 || age > 300) throw new Error('The approval is outside its time window.');

  const message = [
    'patrik-web-release-v1', env.GITHUB_REPOSITORY, env.GITHUB_SHA,
    env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, issued,
  ].join('\n');
  const signature = Buffer.from(encoded, 'base64');
  if (signature.toString('base64') !== encoded ||
      !verify(null, Buffer.from(message), publicKey(env.RELEASE_PUBLIC_KEY), signature)) {
    throw new Error('Invalid approval signature.');
  }
  return true;
}

export async function waitForApproval(env = process.env) {
  const context = releaseContext(env);
  publicKey(env.RELEASE_PUBLIC_KEY);
  if (!env.GH_TOKEN) throw new Error('Missing GitHub token.');
  const deadline = Date.now() + 12 * 60_000;
  const timeout = new Error('No valid approval arrived within 12 minutes.');

  async function github(path) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeout;
    const response = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, 'Cache-Control': 'no-cache' },
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(10_000, remaining)),
    });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
    return response.json();
  }

  console.log(`Waiting for Patrik Approve for ${env.GITHUB_REPOSITORY} at ${env.GITHUB_SHA}.`);
  while (Date.now() < deadline) {
    const statuses = await github(`commits/${env.GITHUB_SHA}/statuses?per_page=100`);
    // GitHub returns newest first. A newer refusal supersedes any earlier approval.
    const status = statuses.find(item => item.context === context);
    if (status) {
      verifyApproval(status, env);
      const head = await github('git/ref/heads/main');
      if (head.object?.sha !== env.GITHUB_SHA) throw new Error('The main branch changed. Request a new release.');
      if (Date.now() >= deadline) throw timeout;
      verifyApproval(status, env);
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `approval=${status.description}\n`);
      return true;
    }
    await timers.setTimeout(Math.min(10_000, Math.max(0, deadline - Date.now())));
  }
  throw timeout;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await waitForApproval();
  console.log('Patrik approved this release. The checked commit is still on main.');
}
