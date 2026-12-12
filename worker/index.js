async function keydojoReceipt(env) {
  const headers = new Headers({ Location: 'https://vim.patriksmid.com/', 'Cache-Control': 'no-store' });
  try {
    // Only the public revision may cross from the protected portfolio to this redirect.
    const receipt = await env.ASSETS.fetch(new Request('https://patriksmid.com/deployment.json'));
    if (receipt.status === 200) {
      const { sha } = await receipt.json();
      if (typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha)) headers.set('X-Deployment-SHA', sha);
    }
  } catch {
    // Keep the redirect working. Verification will reject a missing revision.
  }
  return new Response(null, { status: 303, headers });
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === 'www.patriksmid.com') {
      return Response.redirect(`https://patriksmid.com${url.pathname}${url.search}`, 301);
    }
    if (url.hostname === 'keydojo.patriksmid.com') {
      if (request.method === 'HEAD' && url.pathname === '/') return keydojoReceipt(env);
      return Response.redirect('https://vim.patriksmid.com/', 303);
    }
    const path = url.pathname;
    if (
      path === '/flatbot' || path.startsWith('/flatbot/') ||
      path === '/hub' || path.startsWith('/hub/')
    ) {
      // A Worker route keeps fetch(request) pointed at the existing DNS origin.
      return fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
