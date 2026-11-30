// Drives SiteCrawlImporter.import() with a recording context: a fake site whose pages answer
// slowly and out of order, so the test sees how many fetches run at once and the order the
// importer hands items to the sink.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KnowledgeImporterContext } from '@mastra/core/knowledge';
import { SiteCrawlImporter } from '../src/mastra/importers/site-crawl.ts';

const ORIGIN = 'https://example.com';
const SITEMAP = `${ORIGIN}/docs/sitemap.xml`;
// 25 pages: more than one 20-page pass. Depth order is /docs, then /docs/p00../docs/p23.
const PAGES = [
  `${ORIGIN}/docs`,
  ...Array.from({ length: 24 }, (_, i) => `${ORIGIN}/docs/p${String(i).padStart(2, '0')}`),
];

type Op = { op: 'upsert' | 'remove'; sourceId: string };

function html(title: string, body: string) {
  return `<html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}<p>${'Text. '.repeat(30)}</p></main></body></html>`;
}

async function harness(
  opts: {
    concurrency?: number;
    status?: Record<string, number>;
    throwAt?: string;
  } = {},
) {
  const ops: Op[] = [];
  const state = new Map<string, string>();
  let inFlight = 0;
  let maxInFlight = 0;
  const fetch = async (input: string | URL) => {
    const url = String(input);
    if (url === SITEMAP) {
      return new Response(`<urlset>${PAGES.map(u => `<url><loc>${u}</loc></url>`).join('')}</urlset>`);
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      // Later pages answer sooner, so completion order is the reverse of the sitemap's.
      const index = PAGES.indexOf(url);
      await new Promise(r => setTimeout(r, 5 + (PAGES.length - index) * 2));
      if (url === opts.throwAt) throw new TypeError('fetch failed');
      const status = opts.status?.[url] ?? 200;
      if (status !== 200) return new Response('no', { status });
      const next = PAGES[index + 1];
      return new Response(html(`Page ${index}`, next ? `<a href="${next}">next</a>` : ''));
    } finally {
      inFlight--;
    }
  };
  const input = {
    sitemapUrl: SITEMAP,
    pathPrefix: '/docs',
    ...(opts.concurrency !== undefined && { concurrency: opts.concurrency }),
  };
  const ctx = {
    // Parsed as a run parses them, so the schema's defaults apply.
    settings: await SiteCrawlImporter.definition.parseSettings(input),
    signal: new AbortController().signal,
    fetch,
    state: {
      get: async (k: string) => state.get(k),
      set: async (k: string, v: string) => void state.set(k, v),
    },
    items: {
      upsert: async (item: { sourceId: string }) => void ops.push({ op: 'upsert', sourceId: item.sourceId }),
      remove: async (sourceId: string) => void ops.push({ op: 'remove', sourceId }),
    },
    reportBacklog: () => {},
  } as unknown as KnowledgeImporterContext<never>;
  const importer = new SiteCrawlImporter({
    id: 'cimp_site',
    target: 'docs:acme#site',
    settings: input,
  });
  return { ops, state, ctx, importer, maxInFlight: () => maxInFlight };
}

// What the importer did before concurrent fetching: the root, then the pass's pages in sitemap
// order, each written or removed in turn, then the cursor.
function sequential(pass: string[], gone: string[] = [], failed: string[] = []): Op[] {
  return [
    { op: 'upsert', sourceId: 'site-root:example.com' },
    ...pass
      .filter(u => !failed.includes(u))
      .map(u => ({
        op: gone.includes(u) ? ('remove' as const) : ('upsert' as const),
        sourceId: u,
      })),
  ];
}

test('a pass fetches pages concurrently but hands them to the sink in sitemap order', async () => {
  const h = await harness();
  await h.importer.import(h.ctx);
  assert.ok(h.maxInFlight() > 1, `fetched one page at a time (max in flight ${h.maxInFlight()})`);
  assert.ok(h.maxInFlight() <= 8, `more than the default 8 at once (${h.maxInFlight()})`);
  assert.deepEqual(h.ops, sequential(PAGES.slice(0, 20)));
  assert.equal(h.state.get('next'), '20');

  // The second pass resumes at the cursor and wraps it to 0 at the end.
  h.ops.length = 0;
  await h.importer.import(h.ctx);
  // The end of a full pass also removes the root earlier versions named after host + pathPrefix.
  assert.deepEqual(h.ops, [...sequential(PAGES.slice(20)), { op: 'remove', sourceId: 'site-root:example.com/docs' }]);
  assert.equal(h.state.get('next'), '0');
});

test('concurrency is a setting, and 1 fetches one page at a time', async () => {
  const one = await harness({ concurrency: 1 });
  await one.importer.import(one.ctx);
  assert.equal(one.maxInFlight(), 1);
  assert.deepEqual(one.ops, sequential(PAGES.slice(0, 20)));

  const three = await harness({ concurrency: 3 });
  await three.importer.import(three.ctx);
  assert.equal(three.maxInFlight(), 3);
  assert.deepEqual(three.ops, sequential(PAGES.slice(0, 20)));
});

test('404, 410 and 500 pages keep their place: removed, removed, skipped', async () => {
  const status = { [PAGES[3]!]: 404, [PAGES[7]!]: 410, [PAGES[11]!]: 500 };
  const h = await harness({ status });
  await h.importer.import(h.ctx);
  assert.deepEqual(h.ops, sequential(PAGES.slice(0, 20), [PAGES[3]!, PAGES[7]!], [PAGES[11]!]));
  assert.equal(h.state.get('next'), '20');
});

test('a page whose fetch throws stops the pass there, as before: earlier pages land, no cursor', async () => {
  const h = await harness({ throwAt: PAGES[5] });
  await assert.rejects(h.importer.import(h.ctx), /fetch failed/);
  assert.deepEqual(h.ops, sequential(PAGES.slice(0, 5)));
  assert.equal(h.state.get('next'), undefined);
});

test('a cancel stops the pass at the page it reached and saves the cursor there, as before', async () => {
  const h = await harness();
  const abort = new AbortController();
  (h.ctx as { signal: AbortSignal }).signal = abort.signal;
  const upsert = h.ctx.items.upsert;
  h.ctx.items.upsert = async item => {
    await upsert(item);
    if (item.sourceId === PAGES[2]) abort.abort();
  };
  await h.importer.import(h.ctx);
  assert.deepEqual(h.ops, sequential(PAGES.slice(0, 3)));
  assert.equal(h.state.get('next'), '3');
});
