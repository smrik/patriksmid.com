# patriksmid.com

Patrik Šmid's personal website, built with Astro. Projects, writing, and about
pages build to static files in `dist/`.

## Publishing from GitHub

Cloudflare serves the portfolio while the laptop is off. Pushes and pull
requests run checks only. The first live test of the new approval and recovery
process is pending.

1. Edit the site in GitHub and review the checks.
2. After Patrik asks for a release, run `python3 tools/release.py patriksmid.com`
   on Prestige from the private [websites repo](https://github.com/smrik/websites).
   GitHub starts a new run on `main`, tests the site and builds it.
3. Give Patrik the review link. His passkey approval in Patrik Approve signs
   this repository, commit and run. Each new run needs a fresh approval.
4. GitHub verifies the approval and records the previous Cloudflare version.
   The same runner stages the tested build, switches traffic and checks the
   live commit. Check the run summary for the result.

The check reads `deployment.json` directly when accessible. If Cloudflare
Access requests sign-in, it checks that login address and the existing Keydojo
redirect on the same Worker. The redirect returns the public commit ID on a
`HEAD /` request. The sign-in rules stay in force.

If the live check fails, the workflow restores the previous version while the
failed release still controls traffic. If recovery is uncertain, check the
active version in Cloudflare before retrying.

## Routes

These app routes continue to use their current origin:

- `/flatbot` and `/flatbot/*`
- `/hub` and `/hub/*`

Those apps still depend on their existing host. Their API requests, query strings,
headers, and bodies pass through unchanged. `www.patriksmid.com` sends a permanent
301 redirect to `https://patriksmid.com`, preserving the path and query string.

The Worker uses routes over the existing proxied DNS records. Keep those records
in place so the apps can still reach their origin. Worker-first routing makes the
www redirect run before static files. Each portfolio request therefore invokes
the Worker; the Workers Free plan allows 100,000 Worker requests per day. No paid
plan is enabled by this repository. See [Cloudflare routing](https://developers.cloudflare.com/workers/configuration/routing/routes/)
and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

## Local checks

Use Node.js 24 and npm, as the GitHub workflow does:

```bash
npm ci
npm test
npm run preview
```

`npm test` builds the site, checks detail pages, and checks the cloud routing and
deployment safeguards. `npm run build` also builds the site on its own.
`npm run dev -- --background` starts the development server. Use
`npm run astro -- dev stop` to stop it.

## Where to edit

| Path | Purpose |
| --- | --- |
| `src/pages/` | Portfolio pages and detail routes |
| `src/data/` | Project and writing entries |
| `src/layouts/`, `src/styles/` | Shared page structure and styles |
| `public/` | Files copied into the site |
| `worker/index.js`, `wrangler.jsonc` | Cloud routing and assets |
| `.github/workflows/publish.yml` | Checks and publishing |
| `tests/` | Site, routing, and deployment checks |

## Project workflow

Use [Project workflow](docs/PATRIK_WORKFLOW.md) for tasks, proposals, feedback and review.
