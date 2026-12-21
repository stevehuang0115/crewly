import { createAppsRouter } from './apps.routes.js';

interface Layer { route?: { path: string; methods: Record<string, boolean> } }

describe('Crewly Apps routes', () => {
  const router = createAppsRouter();
  const has = (method: string, path: string) => (router.stack as Layer[]).some((l) => l.route?.path === path && l.route.methods[method]);

  it('registers publish, list, rollback, versions, the data routes and the P3 link / visibility routes and the comment routes', () => {
    for (const [m, p] of [
      ['post', '/publish'],
      ['get', '/'],
      ['post', '/:appId/rollback'],
      ['post', '/:appId/transfer'],
      ['get', '/:appId/versions'],
      ['get', '/:appId/data/:collection'],
      ['post', '/:appId/data/:collection'],
      ['get', '/:appId/data/:collection/:docId'],
      ['get', '/:appId/data/:collection/:docId/field'],
      ['put', '/:appId/data/:collection/:docId'],
      ['patch', '/:appId/data/:collection/:docId'],
      ['delete', '/:appId/data/:collection/:docId'],
      ['post', '/thumbnails/refresh-all'],
      ['post', '/:appId/thumbnail/refresh'],
      ['post', '/:appId/share'],
      ['get', '/:appId/links'],
      ['delete', '/:appId/links/:linkId'],
      ['delete', '/:appId/links'],
      ['post', '/:appId/visibility-request'],
      ['delete', '/:appId/visibility-request'],
      ['post', '/:appId/capability-request'],
      ['delete', '/:appId/capability-request'],
      ['post', '/:appId/make-private'],
      ['get', '/:appId/comments'],
      ['get', '/:appId/comments/:commentId'],
      ['post', '/:appId/comments/:commentId/replies'],
      ['post', '/:appId/comments/:commentId/resolve'],
      ['post', '/:appId/comments/:commentId/reopen'],
      ['post', '/:appId/comments/:commentId/audio'],
      ['get', '/:appId/collaborators'],
      ['post', '/:appId/collaborators/request'],
      ['post', '/:appId/collaborators'],
      ['delete', '/:appId/collaborators/:entryId'],
      ['get', '/:appId/owner'],
      ['put', '/:appId/owner'],
      ['post', '/:appId/collaborators/agents'],
      ['post', '/:appId/files'],
      ['get', '/:appId/files/:fileId'],
      ['get', '/usage'],
      ['get', '/:appId/usage'],
      ['get', '/:appId/files'],
      ['delete', '/:appId/files/:fileId'],
      ['put', '/:appId/files/:fileId/expiry'],
      ['delete', '/:appId/versions/:version'],
      ['get', '/templates'],
      ['get', '/templates/mine'],
      ['post', '/templates/:templateId/use'],
      ['post', '/templates/:templateId/unlist'],
      ['post', '/:appId/template-request'],
      ['post', '/:appId/template-files'],
      ['post', '/handoffs'],
      ['get', '/handoffs'],
      ['get', '/handoffs/:handoffId'],
      ['post', '/handoffs/:handoffId/complete'],
      ['post', '/handoffs/:handoffId/ack'],
      ['delete', '/handoffs/:handoffId'],
      ['post', '/upload-requests'],
      ['get', '/upload-requests/:requestId'],
      ['delete', '/upload-requests/:requestId'],
      ['post', '/shares'],
      ['get', '/shares'],
      ['get', '/shares/:shareId'],
      ['post', '/shares/:shareId/complete'],
      ['delete', '/shares/:shareId'],
    ] as const) {
      expect(has(m, p)).toBe(true);
    }
    expect((router.stack as Layer[]).filter((l) => l.route)).toHaveLength(65);
    // The GET template routes come before any GET /:appId route, so "templates" is never taken for an app id.
    const gets = (router.stack as Layer[]).filter((l) => l.route?.methods['get']).map((l) => l.route!.path);
    expect(gets.indexOf('/templates/mine')).toBeLessThan(gets.findIndex((p) => p.startsWith('/:appId')));
  });
});
