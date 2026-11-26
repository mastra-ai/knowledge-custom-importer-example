import { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { PlatformKnowledge } from '@mastra/platform';
import { SiteCrawlImporter } from './importers/site-crawl';

// Platform sets MASTRA_KNOWLEDGE_INSTANCE_ID, MASTRA_KNOWLEDGE_API_URL and
// MASTRA_KNOWLEDGE_ACCESS_TOKEN on a deploy once its project has Knowledge.
// PlatformKnowledge throws without them, so the app boots without Knowledge
// until then (for example on the first deploy, before you set Knowledge up).
const knowledge = process.env.MASTRA_KNOWLEDGE_INSTANCE_ID
  ? new PlatformKnowledge({ importers: [SiteCrawlImporter] })
  : undefined;

export const mastra = new Mastra({
  ...(knowledge && { knowledge: { main: knowledge } }),
  server: {
    apiRoutes: [
      // Platform starts each importer run here, with a run token as the bearer.
      // requiresAuth: false because the run token is the auth; the claim checks it.
      registerApiRoute('/_mastra/knowledge-importers/run', {
        method: 'POST',
        requiresAuth: false,
        handler: c =>
          knowledge ? knowledge.handleImporterRun(c.req.raw) : c.json({ error: 'Knowledge is not set up' }, 503),
      }),
    ],
  },
});
