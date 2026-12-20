/**
 * Plugin system barrel export.
 *
 * @module services/plugin
 */

export { HookExtensionService, PluginService } from './plugin.service.js';
export type {
  HookName,
  HookHandler,
  HookPayloadMap,
  HookExtension,
  CrewlyPlugin,
  AgentBootPayload,
  TaskVerifyPayload,
  SkillExecutePayload,
  DashboardRenderPayload,
} from './plugin.types.js';
export { HOOK_NAMES } from './plugin.types.js';
