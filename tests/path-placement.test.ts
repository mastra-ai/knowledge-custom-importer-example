// Runs SiteCrawlImporter through Core's own importer runner on in-memory storage and checks that
// pages land by URL path: a URL whose parent URL isn't in the sitemap still nests, under a folder
// the import makes for the missing segment.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Knowledge, KnowledgeImporter, type KnowledgeImporterContext } from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';
import { z } from 'zod';
import { SiteCrawlImporter } from '../src/mastra/importers/site-crawl.ts';

const PAGES: Record<string, string> = {
  'https://example.com/docs': page('Get started'),
  'https://example.com/docs/agents': page('Agents'),
  'https://example.com/docs/agents/tools': page('Tools'),
  'https://example.com/docs/workflows': page('Workflows'),
};

function page(title: string) {
  return `<html><head><title>${title} | Example</title></head><body><main><article><h1>${title}</h1><p>${'Body text. '.repeat(20)}</p></article></main></body></html>`;
}

// The URLs the sitemap lists, in the order it lists them. Each test sets it.
let listed: string[] = [];
let gone = new Set<string>();
const realFetch = globalThis.fetch;
beforeEach(() => {
  listed = Object.keys(PAGES);
  gone = new Set();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://example.com/docs/sitemap.xml') {
      return new Response(`<?xml version="1.0"?><urlset>${listed.map(u => `<url><loc>${u}</loc></url>`).join('')}</urlset>`);
    }
    if (gone.has(url) || !PAGES[url]) return new Response('gone', { status: 404 });
    return new Response(PAGES[url], { headers: { 'content-type': 'text/html' } });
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

async function run(knowledge: Knowledge) {
  const result = await knowledge.importers!.run(binding.id);
  assert.ok(
    typeof result === 'object' && result !== null && 'outcome' in result && result.outcome === 'succeeded',
    JSON.stringify(result),
  );
}

async function tree(storage: InMemoryStore) {
  const store = await storage.getStore('knowledge');
  const { pages } = await store!.listPages({ read: 'all', limit: 1000 });
  const live = pages.filter(p => !p.deletedAt);
  const byId = new Map(live.map(p => [p.id, p]));
  const one = (name: string) => {
    const found = live.filter(p => p.name === name);
    assert.equal(found.length, 1, `one page named ${name}; pages: ${live.map(p => p.name).join(', ')}`);
    return found[0]!;
  };
  const parentName = (name: string) => byId.get(one(name).parentId!)?.name;
  const children = (name: string) => live.filter(p => p.parentId === one(name).id).map(p => p.name).sort();
  return { live, one, parentName, children, named: (name: string) => live.filter(p => p.name === name) };
}

test('a page whose parent URL is not in the sitemap nests under a folder named after the missing segment', async () => {
  listed = ['https://example.com/docs', 'https://example.com/docs/agents/tools', 'https://example.com/docs/workflows'];
  const storage = new InMemoryStore();
  await run(knowledgeWith(storage, new SiteCrawlImporter(binding)));

  const t = await tree(storage);
  assert.equal(t.parentName('Tools'), 'agents');
  assert.equal(t.parentName('agents'), 'Get started');
  assert.equal(t.one('agents').body ?? '', '', 'the folder the import made is empty');
  assert.deepEqual(t.children('Get started'), ['Workflows', 'agents']);
  assert.equal(t.parentName('Get started'), 'example.com');
});

test('when the missing page appears later, it takes its folder over and the children stay put', async () => {
  listed = ['https://example.com/docs', 'https://example.com/docs/agents/tools'];
  const storage = new InMemoryStore();
  const knowledge = knowledgeWith(storage, new SiteCrawlImporter(binding));
  await run(knowledge);
  const before = await tree(storage);
  const folderId = before.one('agents').id;
  const toolsId = before.one('Tools').id;

  listed = Object.keys(PAGES);
  await run(knowledge);
  const t = await tree(storage);
  assert.equal(t.named('agents').length, 0, 'no folder left beside the page');
  assert.equal(t.one('Agents').id, folderId, 'the page took the folder over in place');
  assert.match(t.one('Agents').body ?? '', /Source: https:\/\/example\.com\/docs\/agents/);
  assert.equal(t.one('Tools').id, toolsId);
  assert.equal(t.parentName('Tools'), 'Agents');
});

test('a page gone at the source (404) is removed and the folder it was in stays, empty', async () => {
  listed = ['https://example.com/docs', 'https://example.com/docs/agents/tools'];
  const storage = new InMemoryStore();
  const knowledge = knowledgeWith(storage, new SiteCrawlImporter(binding));
  await run(knowledge);

  gone.add('https://example.com/docs/agents/tools');
  await run(knowledge);
  const t = await tree(storage);
  assert.equal(t.named('Tools').length, 0);
  assert.equal(t.parentName('agents'), 'Get started', 'the folder stays; a person can delete it');
  assert.deepEqual(t.children('agents'), []);
});

test('a sitemap that lists children before their parents gives the same tree', async () => {
  const storage = new InMemoryStore();
  listed = Object.keys(PAGES).reverse();
  await run(knowledgeWith(storage, new SiteCrawlImporter(binding)));
  const t = await tree(storage);
  assert.equal(t.parentName('Tools'), 'Agents');
  assert.equal(t.parentName('Agents'), 'Get started');
  assert.equal(t.parentName('Workflows'), 'Get started');
  assert.equal(t.named('agents').length, 0, 'no folder when every page is in the sitemap');
});

test('pages the parent-based version of this importer saved move to their paths and keep their ids', async () => {
  const storage = new InMemoryStore();
  // What the importer did before it sent paths: a root page at the top, every page by `parent`.
  class ByParent extends KnowledgeImporter({ id: 'site-crawl', label: 'by parent', settings: z.object({}).passthrough() }) {
    async import(ctx: KnowledgeImporterContext) {
      const root = 'site-root:example.com/docs';
      await ctx.items.upsert({ sourceId: root, title: 'example.com/docs', body: 'Pages crawled from https://example.com/docs.', parent: null });
      await ctx.items.upsert({ sourceId: 'https://example.com/docs', title: 'Get started', body: 'old', parent: root });
      await ctx.items.upsert({ sourceId: 'https://example.com/docs/agents', title: 'Agents', body: 'old', parent: 'https://example.com/docs' });
      await ctx.items.upsert({ sourceId: 'https://example.com/docs/agents/tools', title: 'Tools', body: 'old', parent: 'https://example.com/docs/agents' });
    }
  }
  await run(knowledgeWith(storage, new ByParent(binding)));
  const before = await tree(storage);
  const ids = new Map(before.live.map(p => [p.name, p.id]));

  const knowledge = knowledgeWith(storage, new SiteCrawlImporter(binding));
  await run(knowledge);
  const t = await tree(storage);
  for (const name of ['Get started', 'Agents', 'Tools']) {
    assert.equal(t.one(name).id, ids.get(name), `${name} keeps its page id`);
  }
  assert.equal(t.parentName('Tools'), 'Agents');
  assert.equal(t.parentName('Get started'), 'example.com');
  assert.equal(t.parentName('example.com'), 'site');
  assert.equal(t.named('example.com/docs').length, 0, 'the old host + prefix root is gone once it is empty');
  assert.equal(t.one('Agents').key, 'agents', 'the page now has its path segment as its key');

  // A second run finds every page where its path says and writes nothing.
  const versions = new Map(t.live.map(p => [p.id, p.version]));
  await run(knowledge);
  const again = await tree(storage);
  assert.equal(again.live.length, t.live.length);
  for (const p of again.live) assert.equal(p.version, versions.get(p.id), `${p.name} is not rewritten`);
});

test("the site's home page sits under the root page, not on it", async () => {
  PAGES['https://example.com/'] = page('Home');
  try {
    listed = ['https://example.com/', 'https://example.com/docs'];
    const storage = new InMemoryStore();
    const whole = { ...binding, settings: { ...binding.settings, pathPrefix: '/' } };
    await run(knowledgeWith(storage, new SiteCrawlImporter(whole)));
    const t = await tree(storage);
    assert.equal(t.parentName('Home'), 'example.com');
    assert.equal(t.parentName('Get started'), 'example.com');
  } finally {
    delete PAGES['https://example.com/'];
  }
});

test('a folder for an encoded URL segment gets the decoded name', async () => {
  PAGES['https://example.com/docs/caf%C3%A9/menu'] = page('Menu');
  try {
    listed = ['https://example.com/docs', 'https://example.com/docs/caf%C3%A9/menu'];
    const storage = new InMemoryStore();
    await run(knowledgeWith(storage, new SiteCrawlImporter(binding)));
    const t = await tree(storage);
    assert.equal(t.parentName('Menu'), 'café');
    assert.equal(t.parentName('café'), 'Get started');
  } finally {
    delete PAGES['https://example.com/docs/caf%C3%A9/menu'];
  }
});
