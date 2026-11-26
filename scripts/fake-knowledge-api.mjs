// A local stand-in for Platform's Knowledge API session routes, for testing the app without
// Platform. It is backed by Core's own importer host over in-memory Knowledge, so flushes go
// through the same sink rules a hosted Knowledge applies. Not part of the deployed app.
//
//   node scripts/fake-knowledge-api.mjs            # listens on :47960
//   GET /pages                                      # what landed, as JSON
//   GET /runs                                       # each finished run's result
import { createServer } from 'node:http';
import { Knowledge, createKnowledgeImporterHost } from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';

const INSTANCE = process.env.FAKE_INSTANCE_ID ?? 'ki_local_test';
const BINDING = {
  id: 'cimp_site_crawl',
  importer: 'site-crawl',
  target: 'docs:acme#site',
  settings: JSON.parse(process.env.FAKE_SETTINGS ?? '{}'),
  credentials: {},
};

const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$orgId': {} } });
const host = createKnowledgeImporterHost(knowledge, { bindings: [BINDING] });
const finished = [];
const base = `/v1/knowledge-importer-sessions/${INSTANCE}/`;

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

// Every page under the binding's folder, depth first, with its depth below the folder.
async function pages() {
  const storage = await knowledge.getStorage();
  const [scope] = await storage.getScopesByAddress(['docs:acme']);
  if (!scope) return [];
  const folder = await storage.getPageByPath({ scopeId: scope.id, path: ['site'], read: 'all' });
  if (!folder) return [];
  const out = [];
  const walk = async (parentId, depth) => {
    const { pages } = await storage.listChildPages({ parentId, read: 'all', limit: 1000 });
    for (const p of pages) {
      out.push({ id: p.id, name: p.name, depth, chars: p.body?.length ?? 0, body: p.body });
      await walk(p.id, depth + 1);
    }
  };
  await walk(folder.id, 1);
  return out;
}

createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  if (req.method === 'GET' && req.url === '/pages') return send(res, 200, await pages());
  if (req.method === 'GET' && req.url === '/runs') return send(res, 200, finished);
  if (req.method !== 'POST' || !req.url?.startsWith(base)) return send(res, 404, { error: { code: 'not_found' } });
  if (!(req.headers.authorization ?? '').startsWith('Bearer ')) return send(res, 404, { error: { code: 'not_found' } });
  const op = req.url.slice(base.length);
  try {
    let out;
    if (op === 'claim') out = await host.startRun(BINDING.id);
    else if (op === 'flush') out = await host.flush(body);
    else if (op === 'heartbeat') out = await host.heartbeat(body.runId, body.generation);
    else if (op === 'finish') finished.push((out = await host.finishRun(body)));
    else return send(res, 404, { error: { code: 'not_found' } });
    console.log(`[fake-api] ${op} ok`, op === 'finish' ? JSON.stringify(out) : '');
    return send(res, 200, out);
  } catch (error) {
    const status = error?.code ? 409 : (error?.status ?? 500);
    console.log(`[fake-api] ${op} refused`, status, error?.code ?? error?.message);
    return send(res, status, { error: { code: error?.code ?? 'error' } });
  }
}).listen(Number(process.env.PORT ?? 47960), () => console.log(`[fake-api] listening for instance ${INSTANCE}`));
