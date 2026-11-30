// A page whose <meta name="description"> is over Core's description limit (100 estimated tokens)
// must not stop the crawl: Core refuses the whole save for it, and every later run resumes onto it.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Knowledge } from '@mastra/core/knowledge';
import { InMemoryStore, assertKnowledgePageDescriptionWithinBound } from '@mastra/core/storage';
import { SiteCrawlImporter, fitDescription } from '../src/mastra/importers/site-crawl.ts';

const LONG_EN = 'This page explains how agents call tools, stream output and keep memory across many turns. '.repeat(12);
const LONG_CJK = '这是一个很长的页面描述，用来测试导入器是否会截断过长的描述文本。'.repeat(12);

const PAGES: Record<string, string> = {
  'https://example.com/docs/a': page('A', 'Short and fine.'),
  'https://example.com/docs/long': page('Long', LONG_EN),
  'https://example.com/docs/cjk': page('CJK', LONG_CJK),
  'https://example.com/docs/z': page('Z', 'Also fine.'),
};

function page(title: string, description: string) {
  return `<html><head><title>${title}</title><meta name="description" content="${description}"></head><body><main><h1>${title}</h1><p>Body.</p></main></body></html>`;
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://example.com/sitemap.xml') {
      return new Response(`<?xml version="1.0"?><urlset>${Object.keys(PAGES).map(u => `<url><loc>${u}</loc></url>`).join('')}</urlset>`);
    }
    if (!PAGES[url]) return new Response('gone', { status: 404 });
    return new Response(PAGES[url], { headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const binding = { id: 'cimp_site', target: 'docs:acme#site-crawl', settings: { sitemapUrl: 'https://example.com/sitemap.xml' } };

test('fitDescription keeps short text and cuts long text under Core’s limit at a word', () => {
  assert.equal(fitDescription('Short and fine.'), 'Short and fine.');
  for (const long of [LONG_EN, LONG_CJK, 'x'.repeat(5000)]) {
    const cut = fitDescription(long)!;
    assert.doesNotThrow(() => assertKnowledgePageDescriptionWithinBound(cut));
    assert.ok(cut.endsWith('…'));
    assert.ok(long.startsWith(cut.slice(0, -1).trimEnd()));
  }
  assert.ok(!/\s…$/.test(fitDescription(LONG_EN)!), 'no space before the ellipsis');
});

test('a page with an over-long description is saved, cut, and the run succeeds', async () => {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({ storage, scopes: { 'docs:$orgId': {} }, importers: [new SiteCrawlImporter(binding)] });
  const first: any = await knowledge.importers!.run(binding.id);
  assert.equal(first.outcome, 'succeeded', JSON.stringify(first));
  // Root, docs folder and 4 pages.
  assert.equal(first.counts.created, 6);
  assert.equal(first.counts.refused, 0);

  const store: any = await storage.getStore('knowledge');
  const { pages } = await store.listPages({ read: 'all', limit: 1000 });
  const long = pages.find((p: { name: string }) => p.name === 'Long');
  assert.ok(long.description.startsWith('This page explains how agents call tools'));
  assert.ok(long.description.endsWith('…'));
  assert.equal(pages.find((p: { name: string }) => p.name === 'A').description, 'Short and fine.');

  const again: any = await knowledge.importers!.run(binding.id);
  assert.equal(again.outcome, 'succeeded');
  assert.equal(again.counts.updated + again.counts.created, 0, 'unchanged rerun writes nothing');
});
