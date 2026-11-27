import { KnowledgeImporter, type KnowledgeImporterContext } from '@mastra/core/knowledge';
import { NodeHtmlMarkdown } from 'node-html-markdown';
import { type HTMLElement, parse } from 'node-html-parser';
import { z } from 'zod';

/**
 * Crawls a website from its sitemap and writes one Knowledge page per URL.
 *
 * - Every page sits under one root page named after the site, e.g. "mastra.ai/docs".
 * - Pages nest by URL path: /docs/agents/networks lands under /docs/agents.
 * - Links between crawled pages become Knowledge links.
 * - The cursor is a position in the sitemap. Each pass fetches `PAGES_PER_PASS` pages and saves the
 *   position, so a run that stops (cancel, deadline, crash) carries on from there next time.
 * - After the last URL the cursor goes back to the start, so the next run refreshes every page.
 *   Unchanged pages write nothing.
 */
const settings = z.object({
  sitemapUrl: z.string().url().default('https://mastra.ai/docs/sitemap.xml'),
  pathPrefix: z.string().default('/docs'),
  maxPages: z.number().int().min(1).max(5000).default(100),
});
type Settings = z.infer<typeof settings>;

const PAGES_PER_PASS = 20;
const MAX_BODY_CHARS = 200_000;
const USER_AGENT = 'mastra-knowledge-site-crawl-example/1.0';

export class SiteCrawlImporter extends KnowledgeImporter({
  id: 'site-crawl',
  label: 'Website (sitemap crawl)',
  description: 'Crawls a website from its sitemap.xml and keeps one page per URL.',
  settings,
}) {
  async import(ctx: KnowledgeImporterContext<Settings>) {
    const urls = await listUrls(ctx);
    const known = new Set(urls);
    const start = Math.min(Number((await ctx.state.get('next')) ?? 0), urls.length);
    const batch = urls.slice(start, start + PAGES_PER_PASS);

    // Upserted every pass so its children always have it as a parent. Unchanged, it writes nothing.
    // A sitemap with nothing under pathPrefix gets no root: there is nothing to put under it.
    const root = siteRoot(ctx.settings);
    if (urls.length > 0) await ctx.items.upsert({
      sourceId: root.sourceId,
      title: root.title,
      body: `Pages crawled from ${root.url}.`,
      parent: null,
    });

    let done = 0;
    for (const url of batch) {
      if (ctx.signal.aborted) break;
      await importPage(ctx, url, known, root.sourceId);
      done++;
    }

    const next = start + done;
    if (next >= urls.length) {
      // Whole site read. Start over next run, which refreshes changed pages.
      await ctx.state.set('next', '0');
      return;
    }
    // Saving the cursor flushes the pages above with it, so it never runs ahead of what landed.
    await ctx.state.set('next', String(next));
    ctx.reportBacklog();
  }
}

/** The sitemap's URLs under `pathPrefix`, parents before children, capped at `maxPages`. */
async function listUrls(ctx: KnowledgeImporterContext<Settings>): Promise<string[]> {
  const { sitemapUrl, pathPrefix, maxPages } = ctx.settings;
  const found: string[] = [];
  const queue = [sitemapUrl];
  // A sitemap can be an index of other sitemaps; follow those too.
  for (let i = 0; i < queue.length && i < 50; i++) {
    const xml = await fetchText(ctx, queue[i]!, 'application/xml');
    if (xml === undefined) continue;
    const locs = [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map(m => decodeXml(m[1]!));
    if (/<sitemapindex[\s>]/.test(xml)) queue.push(...locs);
    else found.push(...locs);
  }
  const unique = [...new Set(found.map(normalize))].filter(u => new URL(u).pathname.startsWith(pathPrefix));
  const depth = (u: string) => new URL(u).pathname.split('/').filter(Boolean).length;
  return unique.sort((a, b) => depth(a) - depth(b)).slice(0, maxPages);
}

async function importPage(
  ctx: KnowledgeImporterContext<Settings>,
  url: string,
  known: Set<string>,
  rootId: string,
) {
  const res = await ctx.fetch(url, { headers: { accept: 'text/html', 'user-agent': USER_AGENT } });
  // Gone at the source is a positive signal, so the page goes too. Other errors keep it as it is.
  if (res.status === 404 || res.status === 410) return ctx.items.remove(url);
  if (!res.ok) return;
  const html = await res.text();

  // parseNoneClosedTags: pages that leave a tag open still parse into a full tree.
  const root = parse(html, { parseNoneClosedTags: true });
  const main = mainContent(root);
  const title =
    main.querySelector('h1')?.text.trim() ||
    root.querySelector('title')?.text.split(' | ')[0]?.trim() ||
    new URL(url).pathname;
  const description = root.querySelector('meta[name="description"]')?.getAttribute('content')?.trim();

  for (const el of main.querySelectorAll('script, style, nav, header, footer, aside, h1')) el.remove();
  const links = new Set<string>();
  for (const a of main.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href')!;
    // Heading anchors ("Direct link to …") point into the same page; drop them.
    if (href.startsWith('#')) {
      a.remove();
      continue;
    }
    try {
      const target = normalize(new URL(href, url).href);
      if (target !== url && known.has(target)) links.add(target);
    } catch {
      // Not a URL (mailto:, javascript:, …).
    }
  }
  const body = NodeHtmlMarkdown.translate(main.innerHTML).trim().slice(0, MAX_BODY_CHARS);

  await ctx.items.upsert({
    sourceId: url,
    title,
    ...(description && { description }),
    body: `Source: ${url}\n\n${body}`,
    parent: parentOf(url, known) ?? rootId,
    links: [...links].map(sourceId => ({ sourceId })),
    aliases: [url],
  });
}

/**
 * The page's main content: its <main> (or <body>), narrowed to the biggest <article> when that
 * holds most of it. Card lists also use <article>, so a small one is never taken alone.
 */
function mainContent(root: HTMLElement): HTMLElement {
  const outer = root.querySelector('main') ?? root.querySelector('body') ?? root;
  const [article] = outer
    .querySelectorAll('article')
    .sort((a, b) => b.innerHTML.length - a.innerHTML.length);
  return article && article.innerHTML.length > outer.innerHTML.length / 2 ? article : outer;
}

/**
 * The site root page: the sitemap's host plus `pathPrefix`, without the scheme or a trailing slash.
 * Its source id is not a URL, so it never collides with a crawled page.
 */
function siteRoot({ sitemapUrl, pathPrefix }: Settings) {
  const url = new URL(pathPrefix || '/', sitemapUrl);
  const path = url.pathname.replace(/\/+$/, '');
  const title = `${url.host}${path}`;
  return { sourceId: `site-root:${title}`, title, url: `${url.origin}${path}` };
}

/** The nearest crawled URL above this one, or null when the page sits under the site root. */
function parentOf(url: string, known: Set<string>): string | null {
  const u = new URL(url);
  const parts = u.pathname.split('/').filter(Boolean);
  while (parts.length > 1) {
    parts.pop();
    const candidate = normalize(`${u.origin}/${parts.join('/')}`);
    if (known.has(candidate)) return candidate;
  }
  return null;
}

async function fetchText(ctx: KnowledgeImporterContext<Settings>, url: string, accept: string) {
  const res = await ctx.fetch(url, { headers: { accept, 'user-agent': USER_AGENT } });
  return res.ok ? res.text() : undefined;
}

function normalize(url: string): string {
  const u = new URL(url);
  u.hash = '';
  u.search = '';
  return u.pathname.length > 1 && u.pathname.endsWith('/') ? u.href.slice(0, -1) : u.href;
}

function decodeXml(text: string): string {
  return text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}
