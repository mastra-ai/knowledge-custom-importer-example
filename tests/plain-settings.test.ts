// What a person sees when they add the Website importer, and the tree a whole-site crawl makes.
// Runs SiteCrawlImporter through Core's own importer runner on in-memory storage.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Knowledge } from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';
import { SiteCrawlImporter } from '../src/mastra/importers/site-crawl.ts';

const PAGES: Record<string, string> = {
  'https://example.com/': page('Home'),
  'https://example.com/docs': page('Get started'),
  'https://example.com/docs/agents/tools': page('Tools'),
  'https://example.com/blog/hello': page('Hello'),
  'https://example.com/careers': page('Every role\n  is high-impact'),
};

function page(title: string) {
  return `<html><head><title>${title} | Example</title></head><body><main><article><h1>${title}</h1><p>${'Body text. '.repeat(20)}</p></article></main></body></html>`;
}

// The site's sitemap is an index of one child sitemap, like mastra.ai's.
let listed: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  listed = Object.keys(PAGES);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://example.com/sitemap.xml') {
      return new Response('<?xml version="1.0"?><sitemapindex><sitemap><loc>https://example.com/sitemaps/pages.xml</loc></sitemap></sitemapindex>');
    }
    if (url === 'https://example.com/sitemaps/pages.xml') {
      return new Response(`<?xml version="1.0"?><urlset>${listed.map(u => `<url><loc>${u}</loc></url>`).join('')}</urlset>`);
    }
    if (!PAGES[url]) return new Response('gone', { status: 404 });
    return new Response(PAGES[url], { headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

// Only the sitemap: what a person who fills in one field gets.
const binding = { id: 'cimp_site', target: 'docs:acme#site-crawl', settings: { sitemapUrl: 'https://example.com/sitemap.xml' } };

async function run(storage: InMemoryStore) {
  const knowledge = new Knowledge({ storage, scopes: { 'docs:$orgId': {} }, importers: [new SiteCrawlImporter(binding)] });
  return knowledge.importers!.run(binding.id);
}

test('every setting has a title and help text, and pathPrefix is optional with no default', () => {
  const { settingsSchema } = SiteCrawlImporter.toManifest() as {
    settingsSchema: { properties: Record<string, { title?: string; description?: string; default?: unknown }>; required?: string[] };
  };
  assert.deepEqual(Object.keys(settingsSchema.properties).sort(), ['concurrency', 'maxPages', 'pathPrefix', 'sitemapUrl']);
  for (const [name, field] of Object.entries(settingsSchema.properties)) {
    assert.ok(field.title, `${name} has a title`);
    assert.ok(field.description, `${name} has help text`);
  }
  assert.equal(settingsSchema.properties.pathPrefix!.default, undefined, 'no prefilled /docs');
  assert.ok(!settingsSchema.required?.includes('pathPrefix'));
});

test('a crawl with only a sitemap imports every page into a tree that follows the URL path', async () => {
  const storage = new InMemoryStore();
  const result = await run(storage);
  assert.equal((result as { outcome?: string }).outcome, 'succeeded', JSON.stringify(result));

  const store = await storage.getStore('knowledge');
  const { pages } = await store!.listPages({ read: 'all', limit: 1000 });
  const live = pages.filter(p => !p.deletedAt);
  const byId = new Map(live.map(p => [p.id, p]));
  const one = (name: string) => {
    const found = live.filter(p => p.name === name);
    assert.equal(found.length, 1, `one page named ${name}; pages: ${live.map(p => p.name).join(', ')}`);
    return found[0]!;
  };
  const parent = (name: string) => byId.get(one(name).parentId!)?.name;

  // site-crawl › example.com › docs › agents › Tools, not site-crawl › example.com/docs › …
  assert.equal(parent('example.com'), 'site-crawl');
  assert.equal(parent('Get started'), 'example.com');
  assert.equal(one('Get started').key, 'docs');
  assert.equal(parent('agents'), 'Get started');
  assert.equal(parent('Tools'), 'agents');
  assert.equal(parent('blog'), 'example.com');
  assert.equal(parent('Hello'), 'blog');
  assert.equal(parent('Home'), 'example.com');
  assert.equal(parent('Every role is high-impact'), 'example.com', 'a heading over two lines gets a one-line name');
  assert.equal(live.filter(p => p.name.includes('/') && p.name !== '/').length, 0, 'no page is named with a slash path');
});

test('a sitemap that lists no pages fails the run, so an empty import is never a plain success', async () => {
  listed = [];
  const result = (await run(new InMemoryStore())) as { outcome?: string; errorCode?: string; error?: { code?: string } };
  assert.equal(result.outcome, 'failed', JSON.stringify(result));
  assert.equal(result.errorCode ?? result.error?.code, 'source_not_found', JSON.stringify(result));
});
