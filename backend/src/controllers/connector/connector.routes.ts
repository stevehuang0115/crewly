/**
 * Connector access routes — mounted at `/api/connectors`.
 *
 * - GET /access               — every connector's role allowlist
 * - PUT /access/:connectorId  — { allowedRoles: string[] } (empty = every agent)
 * - /remote-mcp                — remote MCP servers (owner only; see remote-mcp.controller):
 *   the catalog (`/remote-mcp/catalog`), a check that stores nothing
 *   (`POST /remote-mcp/check`), in-place changes (`POST /remote-mcp/:id/update`)
 *   and which agents still need a restart (`/remote-mcp/agents`)
 *
 * Rename / remove also answer on POST (`/remote-mcp/:id/rename`,
 * `/remote-mcp/:id/remove`), and a server's role allowlist on
 * `POST /remote-mcp/:id/access`: the Cloud relay only forwards GET and POST,
 * so this is how the portal manages servers on a machine the owner is not at.
 *
 * @module controllers/connector/connector.routes
 */

import { Router } from 'express';
import { getConnectorAccess, updateConnectorAccess } from './connector.controller.js';
import {
  addRemoteMcp,
  authorizeRemoteMcp,
  checkRemoteMcp,
  getRemoteMcpAgents,
  getRemoteMcpCatalog,
  listRemoteMcp,
  removeRemoteMcp,
  renameRemoteMcp,
  setRemoteMcpAccess,
  shareRemoteMcp,
  testRemoteMcp,
  updateRemoteMcp,
} from './remote-mcp.controller.js';
import { saveZohoDraftHandler } from './zoho-draft.controller.js';
import { proxyRemoteMcp } from './remote-mcp-proxy.controller.js';

/**
 * Creates the connector router.
 *
 * @returns Express router
 */
export function createConnectorRouter(): Router {
  const router = Router();
  router.get('/access', getConnectorAccess);
  router.put('/access/:connectorId', updateConnectorAccess);
  router.get('/remote-mcp', listRemoteMcp);
  // What can be connected (GitHub, Supabase, custom MCP) and each one's rules.
  router.get('/remote-mcp/catalog', getRemoteMcpCatalog);
  // "Restart to apply": which running agents lack the current set (report only).
  router.get('/remote-mcp/agents', getRemoteMcpAgents);
  // Test a connection without storing anything.
  router.post('/remote-mcp/check', checkRemoteMcp);
  router.post('/remote-mcp', addRemoteMcp);
  router.patch('/remote-mcp/:id', renameRemoteMcp);
  router.delete('/remote-mcp/:id', removeRemoteMcp);
  router.post('/remote-mcp/:id/test', testRemoteMcp);
  // Start (or reuse) an OAuth sign-in; returns the phone-friendly link.
  router.post('/remote-mcp/:id/authorize', authorizeRemoteMcp);
  // Let all of the owner's computers use one made here.
  router.post('/remote-mcp/:id/share', shareRemoteMcp);
  // Agents only: streamable-HTTP proxy to the server (URL + tokens stay here).
  router.all('/remote-mcp/:id/mcp', proxyRemoteMcp);
  // Agents only: save a Zoho draft (mode forced to draft server-side; CREW-400).
  router.post('/zoho/draft', saveZohoDraftHandler);
  // POST twins for the relay (GET/POST only).
  router.post('/remote-mcp/:id/rename', renameRemoteMcp);
  router.post('/remote-mcp/:id/remove', removeRemoteMcp);
  router.post('/remote-mcp/:id/access', setRemoteMcpAccess);
  // Change a connection in place: token, read-only switch, roles, name.
  router.post('/remote-mcp/:id/update', updateRemoteMcp);
  return router;
}
