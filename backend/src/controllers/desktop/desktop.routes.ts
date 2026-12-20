/**
 * Desktop control routes, mounted at `/api/desktop`.
 *
 * Mirrors the shape of `/api/browser/*` so the two reachable surfaces of a
 * machine look the same from outside.
 *
 * - GET  /status  — usable? busy? paused? stopped?
 * - POST /look    — read the screen (snapshot, ocr, screenshot, displays…)
 * - POST /act     — move the mouse or keyboard
 * - POST /stop    — halt everything, or `{resume:true}` to lift it
 * - GET  /remote        — is remote control allowed here?
 * - PUT  /remote        — allow / forbid it (this machine only, never over the network)
 * - POST /remote/frame  — the owner's live view (JPEG)
 * - POST /remote/input  — the owner's click / type / key / scroll
 * - GET  /permissions          — the two macOS switches (owner)
 * - POST /permissions/open     — open System Settings on a switch's page (owner, this machine)
 * - POST /permissions/test     — screenshot, read a window, nudge the pointer (owner)
 * - POST /permissions/blocked  — the skill was refused for a missing switch (agent)
 *
 * @module controllers/desktop/desktop.routes
 */

import { Router } from 'express';
import { desktopConfirmationCheck, desktopAct, desktopLook, desktopStatus, desktopStop, desktopRemoteGet, desktopRemoteSet, desktopRemoteFrame, desktopRemoteInput, desktopPermissionsGet, desktopPermissionsOpen, desktopPermissionsTest, desktopPermissionsBlocked } from './desktop.controller.js';

/**
 * Build the desktop router.
 *
 * @returns Express router
 */
export function createDesktopRouter(): Router {
  const router = Router();
  router.get('/status', desktopStatus);
  router.post('/look', desktopLook);
  router.post('/act', desktopAct);
  // Stopping is never gated: an owner taking their machine back must not be
  // able to be refused by the thing they are taking it back from.
  router.post('/stop', desktopStop);
  // Asked by the computer-use skill before an irreversible action.
  router.post('/confirmations/check', desktopConfirmationCheck);
  router.get('/remote', desktopRemoteGet);
  router.put('/remote', desktopRemoteSet);
  router.post('/remote/frame', desktopRemoteFrame);
  router.post('/remote/input', desktopRemoteInput);
  // Settings › Computer control: the macOS switches.
  router.get('/permissions', desktopPermissionsGet);
  router.post('/permissions/open', desktopPermissionsOpen);
  router.post('/permissions/test', desktopPermissionsTest);
  router.post('/permissions/blocked', desktopPermissionsBlocked);
  return router;
}
