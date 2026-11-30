// End-to-end local check of the built app, without Platform. It crawls a real website.
// 1. reads the importer manifests the way Platform's deploy wrapper does (mastra.listKnowledge()),
// 2. starts the stand-in Knowledge API and the built server (.mastra/output),
// 3. sends Platform's run trigger twice: the first run crawls MAX_PAGES pages of the mastra.ai docs,
//    the second re-reads them and should change almost nothing.
//
//   pnpm build && node scripts/local-check.mjs
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const API = 'http://127.0.0.1:47960';
const APP = 'http://127.0.0.1:47961';
const INSTANCE = 'ki_local_test';
const MAX_PAGES = Number(process.env.MAX_PAGES ?? 30);
const SETTINGS = {
  sitemapUrl: process.env.SITEMAP_URL ?? 'https://mastra.ai/docs/sitemap.xml',
  ...(process.env.PATH_PREFIX && { pathPrefix: process.env.PATH_PREFIX }),
  maxPages: MAX_PAGES,
};

// Platform sets these when the project has Knowledge. PlatformKnowledge throws without them.
const env = { MASTRA_KNOWLEDGE_INSTANCE_ID: INSTANCE, MASTRA_KNOWLEDGE_API_URL: API, MASTRA_KNOWLEDGE_ACCESS_TOKEN: 'local-test' };
Object.assign(process.env, env);

// 1. What the deploy wrapper reports to Platform at boot.
const { m: mastra } = await import('../.mastra/output/mastra.mjs');
const manifests = Object.values(mastra.listKnowledge()).flatMap(k => (k.importerClasses ?? []).map(c => c.toManifest()));
console.log('[check] importers the deploy will report:', JSON.stringify(manifests));

// 2. Stand-in API and the built server.
const procs = [];
const start = (args, env) => {
  const p = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', d => process.stdout.write(d));
  p.stderr.on('data', d => process.stderr.write(d));
  procs.push(p);
};
start(['scripts/fake-knowledge-api.mjs'], { PORT: '47960', FAKE_INSTANCE_ID: INSTANCE, FAKE_SETTINGS: JSON.stringify(SETTINGS) });
start(['.mastra/output/index.mjs'], { PORT: '47961', ...env });
const up = async url => {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url);
      return;
    } catch {
      await sleep(200);
    }
  }
  throw new Error(`${url} never came up`);
};
await up(`${API}/pages`);
await up(`${APP}/api`);

// The importer puts every crawled page under one root page named after the site.
const rootUrl = new URL(SETTINGS.pathPrefix || '/', SETTINGS.sitemapUrl);
const ROOT_TITLE = `${rootUrl.host}${rootUrl.pathname.replace(/\/+$/, '')}`;

const getJson = async path => (await fetch(`${API}${path}`)).json();
const waitForRun = async n => {
  for (let i = 0; i < 600; i++) {
    const runs = await getJson('/runs');
    if (runs.length >= n) return runs[n - 1];
    await sleep(500);
  }
  throw new Error(`run ${n} never finished`);
};

// 3. Platform's trigger: an empty POST whose bearer is the run token. Only its claims are read here;
// the claim against the Knowledge API is what verifies it.
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = `${b64({ alg: 'none' })}.${b64({ knowledgeImporterRun: { instanceId: INSTANCE, bindingId: 'cimp_site_crawl' } })}.x`;
let failed = false;
const fail = msg => {
  console.log(`[check] FAIL: ${msg}`);
  failed = true;
};

for (const run of [1, 2]) {
  const t0 = Date.now();
  const res = await fetch(`${APP}/_mastra/knowledge-importers/run`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  console.log(`[check] run ${run}: trigger answered ${res.status}`);
  if (res.status !== 202) fail(`run ${run} trigger answered ${res.status}`);
  const result = await waitForRun(run);
  const pages = await getJson('/pages');
  // Folders the host made for URL segments with no page of their own (e.g. /docs/agents when the
  // sitemap only lists /docs/agents/overview). They are empty and are not crawled pages.
  const folders = pages.filter(p => p.depth > 1 && p.chars === 0);
  const crawled = pages.filter(p => !folders.includes(p));
  const nested = crawled.filter(p => p.depth > 1).length;
  const withLinks = pages.filter(p => /\]\(/.test(p.body ?? '')).length;
  console.log(
    `[check] run ${run} finished in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${JSON.stringify(result)}`,
  );
  console.log(
    `[check] after run ${run}: ${crawled.length} pages, ${nested} nested under a parent page, ${withLinks} with links, ` +
      `${folders.length} folders for missing segments (${folders.map(p => p.name).join(', ')})`,
  );
  for (const p of pages.slice(0, 8)) console.log(`[check]   ${'  '.repeat(p.depth - 1)}${p.name} (${p.chars} chars)`);
  if (crawled.length !== MAX_PAGES + 1) fail(`expected ${MAX_PAGES} pages plus the root after run ${run}, got ${crawled.length}`);
  if (run === 2 && (result.counts?.created !== 0 || result.counts?.updated !== 0 || result.counts?.moved !== 0)) {
    fail(`run 2 should change nothing, got ${JSON.stringify(result.counts)}`);
  }
  const top = pages.filter(p => p.depth === 1).map(p => p.name);
  if (top.length !== 1 || top[0] !== ROOT_TITLE) fail(`expected only "${ROOT_TITLE}" at the top, got ${JSON.stringify(top)}`);
  // The default crawl (the Mastra docs) has parent pages in its first 30; another site may not.
  if (run === 1 && !process.env.SITEMAP_URL && nested === 0) fail('no page nested under a parent');
  const thin = crawled.filter(p => p.depth > 1 && p.chars < 100);
  if (thin.length) fail(`pages with almost no body: ${thin.map(p => `${p.name} (${p.chars})`).join(", ")}`);
}
const sample = (await getJson('/pages')).find(p => p.depth > 2);
if (sample) console.log(`[check] sample page "${sample.name}":\n${sample.body.slice(0, 400)}\n[check] …`);

const bad = await fetch(`${APP}/_mastra/knowledge-importers/run`, { method: 'POST' });
console.log(`[check] trigger without a run token answered ${bad.status}`);
if (bad.status !== 401) fail(`no-token trigger answered ${bad.status}`);

// Before Knowledge is set up (first deploy), the app must still boot.
const bare = { ...process.env };
for (const k of Object.keys(env)) delete bare[k];
const p = spawn(process.execPath, ['.mastra/output/index.mjs'], { env: { ...bare, PORT: '47962' }, stdio: 'ignore' });
procs.push(p);
await up('http://127.0.0.1:47962/api');
const early = await fetch('http://127.0.0.1:47962/_mastra/knowledge-importers/run', { method: 'POST' });
console.log(`[check] without Knowledge env: app boots, trigger answered ${early.status}`);
if (early.status !== 503) fail(`no-Knowledge trigger answered ${early.status}`);

for (const p of procs) p.kill();
console.log(failed ? '[check] FAILED' : '[check] PASSED');
process.exit(failed ? 1 : 0);
