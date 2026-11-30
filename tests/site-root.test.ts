// Runs SiteCrawlImporter through Core's own importer runner on in-memory storage, against a fake
// site served from a stubbed fetch, and checks the page tree it leaves.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Knowledge, KnowledgeImporter, type KnowledgeImporterContext } from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';
import { z } from 'zod';
import { SiteCrawlImporter } from '../src/mastra/importers/site-crawl.ts';

const SITE: Record<string, string> = {
  'https://example.com/docs': page('Get started', '<a href="/docs/agents">Agents</a>'),
  'https://example.com/docs/agents': page('Agents', '<a href="/docs/agents/tools">Tools</a>'),
  'https://example.com/docs/agents/tools': page('Tools', '<a href="/docs">Back</a>'),
  'https://example.com/docs/workflows': page('Workflows', '<p>Steps.</p>'),
  'https://example.com/blog/hello': page('Hello', '<p>Not docs.</p>'),
};
const SITEMAP = `<?xml version="1.0"?><urlset>${Object.keys(SITE)
  .map(u => `<url><loc>${u}</loc></url>`)
  .join('')}</urlset>`;

function page(title: string, html: string) {
  return `<html><head><title>${title} | Example</title></head><body><main><article><h1>${title}</h1>${html}<p>${'Body text. '.repeat(20)}</p></article></main></body></html>`;
}

const realFetch = globalThis.fetch;
let gone = new Set<string>();
beforeEach(() => {
  gone = new Set();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://example.com/docs/sitemap.xml') return new Response(SITEMAP);
    if (gone.has(url)) return new Response('gone', { status: 404 });
    const html = SITE[url];
    return html ? new Response(html, { headers: { 'content-type': 'text/html' } }) : new Response('nope', { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const binding = {
  id: 'cimp_site',
  target: 'docs:acme#site',
  settings: { sitemapUrl: 'https://example.com/docs/sitemap.xml', pathPrefix: '/docs', maxPages: 100 },
};

function knowledgeWith(storage: InMemoryStore, importer: NonNullable<ConstructorParameters<typeof Knowledge>[0]['importers']>[number]) {
  return new Knowledge({ storage, scopes: { 'docs:$orgId': {} }, importers: [importer] });
}

function assertSucceeded(result: unknown) {
  assert.ok(
    typeof result === 'object' && result !== null && 'outcome' in result && result.outcome === 'succeeded',
    JSON.stringify(result),
  );
}

async function tree(storage: InMemoryStore) {
  const store = await storage.getStore('knowledge');
  const { pages } = await store!.listPages({ read: 'all', limit: 1000 });
  const byId = new Map(pages.map(p => [p.id, p]));
  const container = pages.find(p => p.name === 'site')!;
  const parentName = (name: string) => {
    const p = pages.find(q => q.name === name);
    return p?.parentId ? byId.get(p.parentId)?.name : undefined;
  };
  return { pages, container, parentName, named: (name: string) => pages.filter(p => p.name === name) };
}

test('a crawl puts every page under one root page named after the site host, and a rerun keeps it', async () => {
  const storage = new InMemoryStore();
  const knowledge = knowledgeWith(storage, new SiteCrawlImporter(binding));

  const first = await knowledge.importers!.run(binding.id);
  assertSucceeded(first);
  const t1 = await tree(storage);

  const [root] = t1.named('example.com');
  assert.ok(root, `no root page; pages: ${t1.pages.map(p => p.name).join(', ')}`);
  assert.equal(t1.named('example.com').length, 1);
  assert.equal(root.parentId, t1.container.id, 'root hangs off the binding container');
  assert.match(root.body ?? '', /https:\/\/example\.com\./);
  // The container holds the root and nothing else.
  assert.deepEqual(
    t1.pages.filter(p => p.parentId === t1.container.id).map(p => p.name),
    ['example.com'],
  );
  assert.equal(t1.parentName('Get started'), 'example.com');
  assert.equal(t1.parentName('Workflows'), 'Get started');
  assert.equal(t1.parentName('Agents'), 'Get started');
  assert.equal(t1.parentName('Tools'), 'Agents');
  assert.equal(t1.named('Hello').length, 0, 'pages outside pathPrefix are not crawled');

  const second = await knowledge.importers!.run(binding.id);
  assertSucceeded(second);
  const t2 = await tree(storage);
  const [root2] = t2.named('example.com');
  assert.equal(t2.named('example.com').length, 1, 'no duplicate root');
  assert.equal(root2!.id, root.id, 'root keeps its id');
  assert.equal(root2!.version, root.version, 'root is not rewritten');
  assert.equal(t2.pages.length, t1.pages.length);
});

test('pages an earlier version left directly under the container move under the root', async () => {
  const storage = new InMemoryStore();
  // The importer before the root page: same binding and source ids, depth-one pages at the top.
  class Before extends KnowledgeImporter({ id: 'site-crawl', label: 'before', settings: z.object({}).passthrough() }) {
    async import(ctx: KnowledgeImporterContext) {
      await ctx.items.upsert({ sourceId: 'https://example.com/docs', title: 'Get started', body: 'old', parent: null });
      await ctx.items.upsert({ sourceId: 'https://example.com/docs/workflows', title: 'Workflows', body: 'old', parent: null });
      await ctx.items.upsert({
        sourceId: 'https://example.com/docs/agents',
        title: 'Agents',
        body: 'old',
        parent: 'https://example.com/docs',
      });
    }
  }
  await knowledgeWith(storage, new Before(binding)).importers!.run(binding.id);
  const before = await tree(storage);
  assert.equal(before.parentName('Get started'), 'site');
  const oldIds = new Map(before.pages.map(p => [p.name, p.id]));

  const after = await knowledgeWith(storage, new SiteCrawlImporter(binding)).importers!.run(binding.id);
  assertSucceeded(after);
  const t = await tree(storage);
  assert.deepEqual(
    t.pages.filter(p => p.parentId === t.container.id).map(p => p.name),
    ['example.com'],
  );
  assert.equal(t.parentName('Get started'), 'example.com');
  assert.equal(t.parentName('Workflows'), 'Get started');
  for (const name of ['Get started', 'Workflows', 'Agents']) {
    assert.equal(t.named(name)[0]!.id, oldIds.get(name), `${name} keeps its page id when it moves`);
  }
});

test('a page gone at the source (404) is removed and the root stays', async () => {
  const storage = new InMemoryStore();
  const knowledge = knowledgeWith(storage, new SiteCrawlImporter(binding));
  await knowledge.importers!.run(binding.id);
  gone.add('https://example.com/docs/workflows');
  await knowledge.importers!.run(binding.id);
  const t = await tree(storage);
  assert.equal(t.named('Workflows').length, 0);
  assert.equal(t.named('example.com').length, 1);
  assert.equal(t.parentName('Get started'), 'example.com');
});

test('a trailing slash in pathPrefix leaves the prefix page out and keeps the host root', async () => {
  const storage = new InMemoryStore();
  const slashed = { ...binding, settings: { ...binding.settings, pathPrefix: '/docs/' } };
  const result = await knowledgeWith(storage, new SiteCrawlImporter(slashed)).importers!.run(binding.id);
  assertSucceeded(result);
  const t = await tree(storage);
  assert.equal(t.named('example.com').length, 1);
  // "/docs/" leaves the /docs page itself out, so its segment becomes a folder the import makes.
  assert.equal(t.parentName('Agents'), 'docs');
  assert.equal(t.parentName('docs'), 'example.com');
});

test('a sitemap with nothing under pathPrefix fails the run and creates no root page', async () => {
  const storage = new InMemoryStore();
  const elsewhere = { ...binding, settings: { ...binding.settings, pathPrefix: '/guides' } };
  const result = (await knowledgeWith(storage, new SiteCrawlImporter(elsewhere)).importers!.run(binding.id)) as {
    outcome?: string;
  };
  assert.equal(result.outcome, 'failed', JSON.stringify(result));
  const t = await tree(storage);
  assert.deepEqual(
    t.pages.filter(p => p.parentId === t.container.id).map(p => p.name),
    [],
  );
});
