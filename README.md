# Knowledge importer example: crawl a website

A Mastra app with one custom Knowledge importer, for Mastra Platform. The
importer, `site-crawl`, reads a website's `sitemap.xml` and keeps one Knowledge
page per URL. By default it crawls the first 100 pages of the Mastra docs.

- Every page sits under one root page named after the site's host, then at its
  URL path: `https://mastra.ai/docs/agents/networks` lands at
  `mastra.ai › docs › agents › networks`. Changing `sitemapUrl` to another host
  starts a new root; the old one stays until you delete it.
- Pages nest by URL path. The importer sends each page's path
  (`['mastra.ai', 'docs', 'agents', 'networks']`) and Knowledge places it there, so
  `/docs/agents/networks` lands under `/docs/agents`. When the sitemap has no
  `/docs/agents` page, Knowledge makes an empty `agents` folder for it. If that
  page appears later, it takes the folder over and the pages under it stay put.
  Folders stay when the pages under them go; you can delete them.
- Links between crawled pages become Knowledge links.
- A run that finds no pages (a wrong sitemap URL, or a `pathPrefix` nothing is
  under) fails with "The source couldn't find what the importer asked for", so
  an empty import never looks like a success.
- Earlier versions named the root after host plus `pathPrefix`
  (`mastra.ai/docs`). After upgrading, the next full pass moves every page under
  the host root, keeping page ids, and then removes that old, empty root.
- Each pass fetches 20 pages and saves its place in the sitemap, so a stopped
  run carries on from there. After the last URL the next run starts over and
  refreshes the pages; unchanged pages write nothing.
- No API keys: it reads public pages.

Files:

- `src/mastra/importers/site-crawl.ts`: the importer class.
- `src/mastra/index.ts`: registers the importer on `PlatformKnowledge` and mounts
  the run route `POST /_mastra/knowledge-importers/run`.
- `scripts/`: a local check against a stand-in Knowledge API (not deployed).
- `tests/`: the importer's page tree, run through Core's importer runner on a
  fake site (`pnpm test`, no internet needed).

Versions: `@mastra/core` 1.87.0-alpha.13, `@mastra/platform` 0.3.0-alpha.1,
`mastra` 1.40.3-alpha.2.

## Settings

Set these in Platform when you add the importer.

| Setting      | Default                              | What it does                                  |
| ------------ | ------------------------------------ | --------------------------------------------- |
| `sitemapUrl` | `https://mastra.ai/docs/sitemap.xml` | The sitemap to read. A sitemap index works.   |
| `pathPrefix` | none                                 | Optional. Only URLs whose path starts with this; leave it empty for the whole sitemap. |
| `maxPages`   | `100`                                | The most pages to keep, 1 to 5000.            |
| `concurrency` | `8`                                 | Pages fetched at once, 1 to 20. Pages are still saved in sitemap order. |

## Install

Use pnpm. `npm install` fails with `ERESOLVE`: npm does not let the prerelease
`@mastra/core@1.87.0-alpha.13` satisfy `@mastra/platform`'s peer range
`>=1.82.0-0 <2.0.0-0`. The committed `pnpm-lock.yaml` makes Platform's builder
install with pnpm.

`pnpm-workspace.yaml` lists the dependencies allowed to run install scripts
(`allowBuilds`). pnpm 11 fails a non-interactive install with
`ERR_PNPM_IGNORED_BUILDS` when a dependency's install script is not approved.
If you add a dependency with an install script, add it there too
(`pnpm approve-builds` does it for you).

## Check it locally

```sh
pnpm install
pnpm build
pnpm test
pnpm check
```

`pnpm check` starts a stand-in Knowledge API (Core's own importer host over
in-memory Knowledge) and the built server. It sends Platform's run trigger
twice: the first run crawls 30 pages of the Mastra docs under the root page, the second re-reads
them and writes nothing new. It needs internet access. The output ends with:

```
[check] after run 1: 31 pages, 30 nested under a parent page, 29 with links, 3 folders for missing segments (agents, auth, connections)
...
[check] trigger without a run token answered 401
[check] without Knowledge env: app boots, trigger answered 503
[check] PASSED
```

Crawl another site with `SITEMAP_URL=… PATH_PREFIX=/ MAX_PAGES=20 pnpm check`.

## Run it on Platform

Your Knowledge project needs this app's Git repo linked to it.

1. If the repo is not linked yet, link it under **Project Settings**, then push
   to the server branch to deploy.
2. Deploy after Knowledge is set up. The deploy then gets
   `MASTRA_KNOWLEDGE_INSTANCE_ID`, `MASTRA_KNOWLEDGE_API_URL` and
   `MASTRA_KNOWLEDGE_ACCESS_TOKEN`, and reports the importer at boot. If the
   project had a deploy before Knowledge, redeploy it.
3. In **Knowledge**, open **Importers**, click **Add importer**, and pick
   **Website (sitemap crawl)** under **Source**. Change the settings if you
   want, then click **Run now**.
