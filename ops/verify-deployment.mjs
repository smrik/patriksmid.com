import assert from 'node:assert/strict';
import timers from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const accessLogin = 'https://wild-wood-1d53.cloudflareaccess.com/cdn-cgi/access/login/patriksmid.com';

async function liveRevision(query) {
  const options = {
    headers: { 'Cache-Control': 'no-cache' },
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  };
  const receipt = await fetch(`https://patriksmid.com/deployment.json?${query}`, options);
  if (receipt.status === 200) return (await receipt.json()).sha;

  // The same Worker serves this public redirect when Access guards the portfolio.
  assert.equal(receipt.status, 302, 'Expected a receipt or a Cloudflare Access redirect');
  assert.ok(receipt.headers.get('location')?.split('?')[0] === accessLogin, 'Unexpected sign-in address');
  const redirect = await fetch(`https://keydojo.patriksmid.com/?${query}`, { ...options, method: 'HEAD' });
  assert.equal(redirect.status, 303, 'Expected the Keydojo redirect');
  assert.ok(redirect.headers.get('location') === 'https://vim.patriksmid.com/', 'Unexpected Keydojo destination');
  return redirect.headers.get('X-Deployment-SHA');
}

export async function verifyDeployment(expectedSha) {
  assert.match(expectedSha ?? '', /^[a-f0-9]{40}$/, 'GITHUB_SHA must be a full commit SHA');
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const sha = await liveRevision(`sha=${expectedSha}&attempt=${attempt}`);
      assert.equal(sha, expectedSha, 'The live commit does not match');
      console.log(`Live deployment matches ${expectedSha}`);
      return;
    } catch (error) {
      if (attempt === 12) throw new Error(`The live site did not confirm ${expectedSha}: ${error.message}`);
      await timers.setTimeout(5000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyDeployment(process.env.GITHUB_SHA);
}
