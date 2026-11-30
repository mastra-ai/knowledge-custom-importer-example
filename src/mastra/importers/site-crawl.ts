import { KnowledgeImporter, KnowledgeImporterSourceError, type KnowledgeImporterContext } from '@mastra/core/knowledge';
import { assertKnowledgePageDescriptionWithinBound } from '@mastra/core/storage';
import { NodeHtmlMarkdown } from 'node-html-markdown';
import { type HTMLElement, parse } from 'node-html-parser';
import { z } from 'zod';

/**
 * Crawls a website from its sitemap and writes one Knowledge page per URL.
 *
 * - Every page sits under one root page named after the site's host, e.g. "mastra.ai", then at its URL
 *   path: /docs/agents is mastra.ai › docs › agents.
 * - Each page is sent with its URL path, and the host places it there: /docs/agents/networks lands
 *   under /docs/agents. When /docs/agents isn't in the sitemap, the host makes an empty `agents`
 *   folder for it, which the page takes over if it shows up later. Folders stay when they empty.
 * - Links between crawled pages become Knowledge links.
 * - The cursor is a position in the sitemap. Each pass fetches `PAGES_PER_PASS` pages and saves the
 *   position, so a run that stops (cancel, deadline, crash) carries on from there next time.
 * - Up to `concurrency` pages of a pass are fetched and converted at once, but they reach the sink
 *   in sitemap order, so the cursor and the page tree come out the same as fetching one at a time.
 * - After the last URL the cursor goes back to the start, so the next run refreshes every page.
 *   Unchanged pages write nothing.
 */
const PAGES_PER_PASS = 20;
// Pages fetched at once. On the Mastra docs a 20-page pass fetches in ~2.3 s one at a time, ~0.6 s at 8
// and ~0.5 s at 20, while saving that pass on Platform takes ~20 s: past 8 only adds load on the site.
const DEFAULT_CONCURRENCY = 8;

const settings = z.object({
  sitemapUrl: z.string().url().default('https://mastra.ai/docs/sitemap.xml').meta({
    title: 'Sitemap URL',
    description:
      "The site's sitemap.xml, for example https://example.com/sitemap.xml. A sitemap index of other sitemaps works too.",
  }),
  pathPrefix: z.string().optional().meta({
    title: 'Only pages under this path',
    description:
      'Leave empty to import every page in the sitemap. To import part of the site, give a URL path such as /docs: only pages whose path starts with it are imported. Pages always sit under the site, then their URL path, for example mastra.ai › docs › agents.',
  }),
  maxPages: z.number().int().min(1).max(5000).default(100).meta({
    title: 'Most pages to import',
    description: 'The import stops after this many pages, shallowest first (1 to 5,000).',
  }),
  concurrency: z.number().int().min(1).max(PAGES_PER_PASS).default(DEFAULT_CONCURRENCY).meta({
    title: 'Pages fetched at once',
    description: `How many pages are downloaded at the same time (1 to ${PAGES_PER_PASS}). Lower it if the site limits requests.`,
  }),
});
type Settings = z.infer<typeof settings>;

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
    // An empty list is a setup mistake (wrong sitemap, or a path nothing is under), not an empty
    // site: fail so the run says so instead of succeeding with nothing imported.
    if (urls.length === 0) {
      const { sitemapUrl, pathPrefix } = ctx.settings;
      throw new KnowledgeImporterSourceError(
        `No pages found in ${sitemapUrl}${pathPrefix ? ` under ${pathPrefix}` : ''}.`,
        404,
      );
    }
    const known = new Set(urls);
    const start = Math.min(Number((await ctx.state.get('next')) ?? 0), urls.length);
    const batch = urls.slice(start, start + PAGES_PER_PASS);

    // Upserted every pass so its children always have it as a parent. Unchanged, it writes nothing.
    const root = siteRoot(ctx.settings);
    await ctx.items.upsert({
      sourceId: root.sourceId,
      title: root.title,
      body: `Pages crawled from ${root.url}.`,
      path: [root.title],
    });

    const loads = loadInOrder(batch, ctx.settings.concurrency, url => loadPage(ctx, url, known, root.title));
    let done = 0;
    for (const load of loads) {
      if (ctx.signal.aborted) break;
      const page = await load;
      if (page && 'remove' in page) await ctx.items.remove(page.remove);
      else if (page) await ctx.items.upsert(page.item);
      done++;
    }

    const next = start + done;
    if (next >= urls.length) {
      // Whole site read. Start over next run, which refreshes changed pages.
      // Earlier versions named the root after host + pathPrefix ("mastra.ai/docs"). Every page has
      // moved under the host root by now, so that old root is empty: remove it.
      const legacy = legacyRootId(ctx.settings);
      if (legacy) await ctx.items.remove(legacy);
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
  const unique = [...new Set(found.map(normalize))].filter(u => !pathPrefix || new URL(u).pathname.startsWith(pathPrefix));
  const depth = (u: string) => new URL(u).pathname.split('/').filter(Boolean).length;
  return unique.sort((a, b) => depth(a) - depth(b)).slice(0, maxPages);
}

/**
 * Starts `load` for every URL, at most `limit` at a time and in list order, and returns one promise
 * per URL in the same order. A load that fails stops new loads from starting; the caller sees the
 * error when it reaches that URL, and the URLs before it have loaded by then.
 */
function loadInOrder<T>(urls: string[], limit: number, load: (url: string) => Promise<T>): Promise<T>[] {
  let next = 0;
  const settle: { resolve: (v: T) => void; reject: (e: unknown) => void }[] = [];
  const results = urls.map(() => new Promise<T>((resolve, reject) => settle.push({ resolve, reject })));
  // The caller stops at the first failure and never awaits the rest; don't report those as unhandled.
  for (const r of results) r.catch(() => {});
  const worker = async () => {
    while (next < urls.length) {
      const i = next++;
      try {
        settle[i]!.resolve(await load(urls[i]!));
      } catch (error) {
        settle[i]!.reject(error);
        // Nothing after a failure starts, so the URLs still waiting would never settle.
        for (let j = next; j < urls.length; j++) settle[j]!.reject(error);
        next = urls.length;
      }
    }
  };
  for (let w = 0; w < Math.min(limit, urls.length); w++) void worker();
  return results;
}

type LoadedPage =
  | { remove: string }
  | { item: Parameters<KnowledgeImporterContext<Settings>['items']['upsert']>[0] }
  | undefined;

async function loadPage(
  ctx: KnowledgeImporterContext<Settings>,
  url: string,
  known: Set<string>,
  rootTitle: string,
): Promise<LoadedPage> {
  if (ctx.signal.aborted) return undefined;
  const res = await ctx.fetch(url, { headers: { accept: 'text/html', 'user-agent': USER_AGENT } });
  // Gone at the source is a positive signal, so the page goes too. Other errors keep it as it is.
  if (res.status === 404 || res.status === 410) return { remove: url };
  if (!res.ok) return undefined;
  const html = await res.text();

  // parseNoneClosedTags: pages that leave a tag open still parse into a full tree.
  const root = parse(html, { parseNoneClosedTags: true });
  const main = mainContent(root);
  // Collapsed: a heading split over lines ("every role\nis high-impact") makes a one-line name.
  const title = (
    main.querySelector('h1')?.text.trim() ||
    root.querySelector('title')?.text.split(' | ')[0]?.trim() ||
    new URL(url).pathname
  ).replace(/\s+/g, ' ');
  const description = fitDescription(root.querySelector('meta[name="description"]')?.getAttribute('content'));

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

  return {
    item: {
      sourceId: url,
      title,
      ...(description && { description }),
      body: `Source: ${url}\n\n${body}`,
      path: [rootTitle, ...pathOf(url)],
      links: [...links].map(sourceId => ({ sourceId })),
      aliases: [url],
    },
  };
}

/**
 * A meta description cut to fit Core's page description limit (100 estimated tokens). Core refuses
 * a longer one and fails the whole save, so one long description would stop every later run.
 * Cuts at a word where it can, and checks with Core's own rule so the estimate can't disagree.
 */
export function fitDescription(raw: string | undefined): string | undefined {
  const text = raw?.trim();
  if (!text || fits(text)) return text || undefined;
  let cut = text.slice(0, 400);
  while (cut && !fits(`${cut}…`)) {
    const shorter = cut.slice(0, Math.floor(cut.length * 0.9));
    const space = shorter.lastIndexOf(' ');
    cut = space > shorter.length / 2 ? shorter.slice(0, space) : shorter;
  }
  return `${cut.trimEnd()}…`;
}

function fits(text: string): boolean {
  try {
    assertKnowledgePageDescriptionWithinBound(text);
    return true;
  } catch {
    return false;
  }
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
 * The site root page: the sitemap's host. Pages go under it at their full URL path, so
 * `pathPrefix` narrows what is imported but never renames the root. Its source id is not a URL, so
 * it never collides with a crawled page.
 */
function siteRoot({ sitemapUrl }: Settings) {
  const url = new URL(sitemapUrl);
  return { sourceId: `site-root:${url.host}`, title: url.host, url: url.origin };
}

/** The root's source id before roots were named after the host alone, when it differs. */
function legacyRootId({ sitemapUrl, pathPrefix }: Settings): string | undefined {
  const path = new URL(pathPrefix || '/', sitemapUrl).pathname.replace(/\/+$/, '');
  return path ? `site-root:${new URL(sitemapUrl).host}${path}` : undefined;
}

/**
 * The URL's path segments, decoded: `/docs/agents/tools` → `['docs', 'agents', 'tools']`. The host
 * places the page at that path under the site root and makes a folder for any segment no page has
 * (here `agents`, when /docs/agents isn't in the sitemap). The site's home page (`/`) has no
 * segments, so it gets `/`, which no URL segment can be.
 */
function pathOf(url: string): string[] {
  const segments = new URL(url).pathname.split('/').filter(Boolean).map(segment => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  return segments.length > 0 ? segments : ['/'];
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
