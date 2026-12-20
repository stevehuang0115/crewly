/**
 * Computer control setup
 *
 * API client for Settings › Computer control (`/api/desktop/permissions`):
 * the two macOS switches, opening System Settings on the right page, and the
 * test. Uses the shared axios instance, so the API-token interceptors apply.
 *
 * @module services/computer-control.service
 */

import axios, { isAxiosError } from 'axios';
import type { ApiResponse } from '../types';

/** Endpoints. */
export const COMPUTER_CONTROL_API = {
  STATUS: '/api/desktop/permissions',
  OPEN: '/api/desktop/permissions/open',
  TEST: '/api/desktop/permissions/test',
} as const;

/** A macOS switch computer control needs. */
export type DesktopPermission = 'accessibility' | 'screen-recording';

/** An agent refused for a switch that is off. */
export interface BlockedAgent {
  agentSession: string;
  agentName: string;
  permission: DesktopPermission;
  task?: string;
  since: number;
}

/** State of the setup. */
export interface ComputerControlStatus {
  /** False off macOS */
  supported: boolean;
  platform: string;
  accessibility: boolean;
  screenRecording: boolean;
  /** The app to switch on in System Settings; `name` is null when it is not known */
  grantTo: { name: string | null; source: 'ancestor' | 'remembered' | 'unknown' };
  blocked: BlockedAgent[];
}

/** One line of the test. */
export interface ComputerControlCheck {
  id: 'screenshot' | 'read-window' | 'pointer';
  ok: boolean;
  detail: string;
  reason?: string;
}

/** Result of the test. */
export interface ComputerControlTest {
  ok: boolean;
  checks: ComputerControlCheck[];
}

/**
 * Unwrap `{ success, data }`, or throw the server's own sentence.
 *
 * @param request - The call
 * @param fallback - Message when the server gave none
 * @returns The data
 */
async function call<T>(request: () => Promise<{ data: ApiResponse<T> }>, fallback: string): Promise<T> {
  try {
    const response = await request();
    if (!response.data.success || response.data.data === undefined) throw new Error(response.data.error || fallback);
    return response.data.data;
  } catch (err) {
    if (isAxiosError(err)) {
      const body = err.response?.data as (ApiResponse<unknown> & { message?: string }) | undefined;
      throw new Error(body?.message || body?.error || err.message || fallback);
    }
    throw err instanceof Error ? err : new Error(fallback);
  }
}

/** Client. */
export const computerControlService = {
  /**
   * The switches, the app to switch on, and agents waiting on one.
   *
   * @returns The setup's state
   */
  status(): Promise<ComputerControlStatus> {
    return call(() => axios.get<ApiResponse<ComputerControlStatus>>(COMPUTER_CONTROL_API.STATUS), 'Failed to read the computer control setup');
  },

  /**
   * Open System Settings on a switch's page.
   *
   * @param permission - Which switch
   * @returns Whether it opened, and whether macOS was asked to list the app
   */
  openSettings(permission: DesktopPermission): Promise<{ opened: boolean; requested: boolean }> {
    return call(() => axios.post<ApiResponse<{ opened: boolean; requested: boolean }>>(COMPUTER_CONTROL_API.OPEN, { permission }), 'Failed to open System Settings');
  },

  /**
   * Take a screenshot, read the window in front, move the pointer and put it back.
   *
   * @returns One line per check
   */
  runTest(): Promise<ComputerControlTest> {
    return call(() => axios.post<ApiResponse<ComputerControlTest>>(COMPUTER_CONTROL_API.TEST, {}), 'Failed to run the test');
  },
};
