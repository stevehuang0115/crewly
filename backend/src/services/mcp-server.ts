/**
 * Crewly MCP Server Service
 *
 * Exposes Crewly capabilities as MCP (Model Context Protocol) tools so that
 * external AI tools — Claude Code, Cursor, Windsurf, etc. — can manage
 * Crewly teams via the standard MCP protocol.
 *
 * This is Crewly's unique differentiator: no competitor offers a
 * "team management backend" controllable via MCP.
 *
 * Supported tools:
 * - crewly_get_teams — List all teams and their members/status
 * - crewly_create_team — Create a new team with members
 * - crewly_assign_task — Give a task to a specific agent (creates a WorkItem via the running backend)
 * - crewly_get_status — Get agent/team status
 * - crewly_recall_memory — Search team memory/knowledge
 * - crewly_send_message — Send a message to an agent (or the orchestrator)
 * - crewly_get_agent_output — Read what an agent's session shows right now
 *
 * Tools that need the running backend start it once when it does not answer
 * (when the caller passes `ensureBackend`, as `crewly mcp-server` does).
 *
 * @module services/mcp-server
 */

import { brand } from '../../../config/brand.js';
import { deriveMemberSessionName } from '../utils/member-session-name.utils.js';
import { StorageService } from './core/storage.service.js';
import { MemoryService } from './memory/memory.service.js';
import type { Team, TeamMember } from '../types/index.js';
import { v4 as uuidv4 } from 'uuid';
import { getLocalApiBaseUrl } from '../utils/local-api-url.utils.js';
import { stripAnsiCodes } from '../utils/terminal-string-ops.js';
import { ORCHESTRATOR_SESSION_NAME } from '../constants.js';
import { getCredentialStoreService } from './credential/credential-store.service.js';
import { GeminiCliWorkspaceHelper } from './credential/helpers/gemini-cli-workspace.helper.js';
import { getSkillExecutorService } from './skill/skill-executor.service.js';
import type { SkillExecutionContext } from '../types/skill.types.js';
import { TOOL_DEFINITIONS } from './mcp-tool-definitions.js';
import { readExistingApiToken } from './core/api-token.service.js';
import { McpInboxTools, type InboxToolOutcome } from './mcp-inbox-tools.js';
import { McpWorkflowTools, type WorkflowToolOutcome } from './mcp-workflow-tools.js';

// ========================= Constants =========================

/**
 * MCP Server configuration constants.
 */
export const MCP_SERVER_CONSTANTS = {
  /** Server identification sent during MCP handshake */
  SERVER_INFO: {
    NAME: 'crewly-mcp-server',
    VERSION: '1.0.0',
  },
  /** Tool name prefix for namespacing */
  TOOL_PREFIX: 'crewly',
  /** crewly_assign_task: WorkItem title / description caps (callers cap description at 500) */
  ASSIGN_TASK: {
    TITLE_MAX_CHARS: 120,
    DESCRIPTION_MAX_CHARS: 500,
  },
  /** crewly_send_message: how the agent sees who wrote */
  OWNER_MESSAGE_PREFIX: '[From the owner, via their own coding agent]',
  /** crewly_get_agent_output: lines read by default / at most, and the size returned at most */
  AGENT_OUTPUT: {
    DEFAULT_LINES: 80,
    MAX_LINES: 400,
    MAX_CHARS: 12_000,
  },
} as const;

// ========================= Types =========================

/**
 * Configuration for the Crewly MCP Server.
 */
export interface CrewlyMcpServerConfig {
  /** Path to the crewly home directory (default: ~/.crewly) */
  crewlyHome?: string;
  /** HTTP client used to reach the local backend (tests inject one) */
  fetchImpl?: typeof fetch;
  /**
   * Start the local backend when it does not answer. Called at most once at a
   * time, and only after a request could not connect. Without it a tool that
   * needs the backend reports that Crewly is not running.
   */
  ensureBackend?: () => Promise<unknown>;
}

/** An agent a tool call names, resolved to its session. */
interface ResolvedAgent {
  sessionName: string;
  name: string;
  teamName: string | null;
}

/**
 * Result returned by MCP tool handlers.
 */
interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

// Tool definitions live in `./mcp-tool-definitions.ts` so this file can stay
// focused on routing, lifecycle, and handler implementations.

// ========================= Service =========================

/**
 * CrewlyMcpServer exposes Crewly team management capabilities as MCP tools.
 *
 * External AI tools can connect to this server via stdio transport and use
 * the provided tools to create teams, assign tasks, check status, search
 * memory, and send messages — all through the standard MCP protocol.
 *
 * @example
 * ```typescript
 * const mcpServer = new CrewlyMcpServer();
 * await mcpServer.start(); // Starts on stdio
 * ```
 *
 * @example Claude Code configuration (~/.claude/claude_desktop_config.json):
 * ```json
 * {
 *   "mcpServers": {
 *     "crewly": {
 *       "command": "npx",
 *       "args": ["crewly", "mcp-server"]
 *     }
 *   }
 * }
 * ```
 */
export class CrewlyMcpServer {
  private server: any | null = null;
  private readonly storage: StorageService;
  private readonly memory: MemoryService;
  private transport: any | null = null;
  private stdioTransportCtor: (new () => any) | null = null;
  /** HTTP client for the local backend API (see {@link CrewlyMcpServerConfig.fetchImpl}) */
  private readonly fetchImpl: typeof fetch;
  /** Starts the backend when it is down (see {@link CrewlyMcpServerConfig.ensureBackend}) */
  private readonly ensureBackend: (() => Promise<unknown>) | null;
  /** The start in progress, shared by the calls that arrive meanwhile */
  private startingBackend: Promise<unknown> | null = null;
  private geminiCliHelper: GeminiCliWorkspaceHelper | null = null;

  private getGeminiCliHelper(): GeminiCliWorkspaceHelper {
    if (!this.geminiCliHelper) {
      this.geminiCliHelper = new GeminiCliWorkspaceHelper(getCredentialStoreService());
    }
    return this.geminiCliHelper;
  }

  /**
   * Creates a new CrewlyMcpServer instance.
   *
   * @param config - Optional server configuration
   */
  constructor(config?: CrewlyMcpServerConfig) {
    this.storage = StorageService.getInstance(config?.crewlyHome);
    this.fetchImpl = config?.fetchImpl ?? ((input, init) => fetch(input, init));
    this.ensureBackend = config?.ensureBackend ?? null;
    this.memory = MemoryService.getInstance();
    this.tryInitializeWithRequire();
  }

  /**
   * Register MCP request handlers for tool listing and tool calling.
   */
  private registerHandlers(
    schemas: { listTools: unknown; callTool: unknown },
  ): void {
    if (!this.server) {
      throw new Error('MCP server is not initialized');
    }

    // Handle tools/list request
    this.server.setRequestHandler(schemas.listTools, async () => ({
      tools: TOOL_DEFINITIONS.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    }));

    // Handle tools/call request
    this.server.setRequestHandler(schemas.callTool, async (request: any) => {
      const { name, arguments: args } = request.params;
      const result = await this.handleToolCall(name, args ?? {});
      return result as unknown as Record<string, unknown>;
    });
  }

  /**
   * Build the Server + transport + handlers from already-loaded SDK modules.
   * Returns false if any expected SDK symbol is missing (so the caller can
   * decide whether to throw or silently fall back). Both `ensureInitialized`
   * (dynamic import) and `tryInitializeWithRequire` (CommonJS require) feed
   * their loaded modules through here.
   */
  private installSdkModules(
    serverModule: any,
    stdioModule: any,
    typesModule: any,
  ): boolean {
    const ServerCtor = serverModule.Server ?? serverModule.default?.Server;
    const StdioTransportCtor =
      stdioModule.StdioServerTransport ?? stdioModule.default?.StdioServerTransport;
    const listTools = typesModule.ListToolsRequestSchema;
    const callTool = typesModule.CallToolRequestSchema;

    if (!ServerCtor || !StdioTransportCtor || !listTools || !callTool) {
      return false;
    }

    this.server = new ServerCtor(
      {
        name: MCP_SERVER_CONSTANTS.SERVER_INFO.NAME,
        version: MCP_SERVER_CONSTANTS.SERVER_INFO.VERSION,
      },
      { capabilities: { tools: {} } },
    );
    this.stdioTransportCtor = StdioTransportCtor;
    this.registerHandlers({ listTools, callTool });
    return true;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.server && this.stdioTransportCtor) {
      return;
    }

    const serverModule = (await import('@modelcontextprotocol/sdk/server/index.js')) as any;
    const stdioModule = (await import('@modelcontextprotocol/sdk/server/stdio.js')) as any;
    const typesModule = (await import('@modelcontextprotocol/sdk/types.js')) as any;

    if (!this.installSdkModules(serverModule, stdioModule, typesModule)) {
      throw new Error('Failed to load MCP server SDK modules');
    }
  }

  private tryInitializeWithRequire(): void {
    if (this.server && this.stdioTransportCtor) {
      return;
    }

    try {
      const req = (0, eval)('require') as ((id: string) => any) | undefined;
      if (!req) {
        return;
      }

      const serverModule = req('@modelcontextprotocol/sdk/server/index.js');
      const stdioModule = req('@modelcontextprotocol/sdk/server/stdio.js');
      const typesModule = req('@modelcontextprotocol/sdk/types.js');

      this.installSdkModules(serverModule, stdioModule, typesModule);
    } catch {
      // Ignore in environments where `require` cannot load ESM SDK modules.
      // `ensureInitialized()` will use dynamic import on demand.
    }
  }

  /**
   * Route a tool call to the appropriate handler.
   *
   * @param name - Tool name
   * @param args - Tool arguments
   * @returns Tool result with content blocks
   */
  private async handleToolCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    try {
      switch (name) {
        case 'crewly_get_teams':
          return await this.handleGetTeams(args);
        case 'crewly_create_team':
          return await this.handleCreateTeam(args);
        case 'crewly_assign_task':
          return await this.handleAssignTask(args);
        case 'crewly_get_status':
          return await this.handleGetStatus(args);
        case 'crewly_recall_memory':
          return await this.handleRecallMemory(args);
        case 'crewly_send_message':
          return await this.handleSendMessage(args);
        case 'crewly_get_agent_output':
          return await this.handleGetAgentOutput(args);
        case 'crewly_credential_list':
          return await this.handleCredentialList(args);
        case 'crewly_credential_add_api_key':
          return await this.handleCredentialAddApiKey(args);
        case 'crewly_credential_oauth_import_gemini_cli':
          return await this.handleCredentialImportGeminiCli(args);
        case 'crewly_credential_clear_gemini_cli_file':
          return await this.handleCredentialClearGeminiCliFile();
        case 'crewly_credential_delete':
          return await this.handleCredentialDelete(args);
        case 'crewly_execute_skill':
          return await this.handleExecuteSkill(args);
        case 'crewly_list_workflows':
          return await this.workflowTool((tools) => tools.listWorkflows());
        case 'crewly_run_workflow':
          return await this.workflowTool((tools) => tools.runWorkflow(args));
        case 'crewly_get_run':
          return await this.workflowTool((tools) => tools.getRun(args));
        case 'crewly_stop_run':
          return await this.workflowTool((tools) => tools.stopRun(args));
        case 'crewly_inbox':
          return await this.inboxTool((tools) => tools.inbox(args));
        case 'crewly_answer':
          return await this.inboxTool((tools) => tools.answer(args));
        default:
          return this.errorResult(`Unknown tool: ${name}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.errorResult(`Tool "${name}" failed: ${message}`);
    }
  }

  // ========================= Member formatters =========================

  /**
   * Format a TeamMember for an MCP response. Three variants share the
   * same base (id/name/role/agentStatus/workingStatus); `includeRuntime`
   * adds `runtimeType` + `sessionName`, and `includeTickets` adds
   * `currentTickets`. Keeping all three paths in one place so that a
   * field added to the member shape only needs to be surfaced once.
   */
  private formatMember(
    m: TeamMember,
    opts: { includeRuntime?: boolean; includeTickets?: boolean } = {},
  ): Record<string, unknown> {
    const base: Record<string, unknown> = {
      id: m.id,
      name: m.name,
      role: m.role,
      agentStatus: m.agentStatus,
      workingStatus: m.workingStatus,
    };
    if (opts.includeRuntime) {
      base.runtimeType = m.runtimeType;
      base.sessionName = m.sessionName;
    }
    if (opts.includeTickets) {
      base.currentTickets = m.currentTickets;
    }
    return base;
  }

  // ========================= Tool Handlers =========================

  /**
   * Handle crewly_get_teams: list all teams and their members.
   *
   * @param args - Optional { teamId } to filter
   * @returns Formatted team list
   */
  private async handleGetTeams(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const teams = await this.storage.getTeams();
    const teamId = args.teamId as string | undefined;

    let filtered: Team[];
    if (teamId) {
      filtered = teams.filter((t) => t.id === teamId);
      if (filtered.length === 0) {
        return this.errorResult(`Team not found: ${teamId}`);
      }
    } else {
      filtered = teams;
    }

    const result = filtered.map((team) => ({
      id: team.id,
      name: team.name,
      description: team.description,
      memberCount: team.members.length,
      members: team.members.map((m) => this.formatMember(m, { includeRuntime: true })),
      projectIds: team.projectIds,
    }));

    return this.successResult(result);
  }

  /**
   * Handle crewly_create_team: create a new team with members.
   *
   * @param args - { name, description?, members: [{name, role, runtimeType?}] }
   * @returns Created team info
   */
  private async handleCreateTeam(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const name = args.name as string;
    const description = args.description as string | undefined;
    const rawMembers = args.members;

    if (!name) {
      return this.errorResult('Team name is required');
    }
    if (!Array.isArray(rawMembers) || rawMembers.length === 0) {
      return this.errorResult('At least one member is required (members must be a non-empty array)');
    }
    const memberSpecs = rawMembers as Array<{
      name: string;
      role: string;
      runtimeType?: string;
    }>;

    const teamId = uuidv4();
    const now = new Date().toISOString();

    const members: TeamMember[] = memberSpecs.map((spec) => {
      const memberId = uuidv4();
      return {
        id: memberId,
        name: spec.name,
        sessionName: deriveMemberSessionName(name, spec.name, memberId),
        role: spec.role as TeamMember['role'],
        systemPrompt: '',
        agentStatus: 'inactive' as const,
        workingStatus: 'idle' as const,
        runtimeType: (spec.runtimeType || 'claude-code') as TeamMember['runtimeType'],
        createdAt: now,
        updatedAt: now,
      };
    });

    const team: Team = {
      id: teamId,
      name,
      description,
      members,
      projectIds: [],
      createdAt: now,
      updatedAt: now,
    };

    await this.storage.saveTeam(team);

    return this.successResult({
      message: `Team "${name}" created with ${members.length} member(s)`,
      teamId,
      members: members.map((m) => ({
        id: m.id,
        name: m.name,
        role: m.role,
        sessionName: m.sessionName,
      })),
    });
  }

  /**
   * Handle crewly_assign_task: give a task to a specific agent as a real
   * WorkItem in the task pool.
   *
   * The MCP server runs in its own process, so it does not touch the pool
   * file itself — it asks the running Crewly backend
   * (`POST /api/task-pool/add`), which validates the target, stores the item
   * and dispatches it to the agent like any delegated work. Until 2026-09-28
   * this only appended a made-up id to the member's `currentTickets`, which
   * nothing ever read.
   *
   * @param args - { teamId, memberId, task }
   * @returns The new WorkItem id, or an error when the backend refuses or is down
   */
  private async handleAssignTask(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const teamId = args.teamId as string;
    const memberId = args.memberId as string;
    const task = typeof args.task === 'string' ? args.task.trim() : '';

    if (!teamId || !memberId || !task) {
      return this.errorResult('teamId, memberId, and task are required');
    }

    const teams = await this.storage.getTeams();
    const team = teams.find((t) => t.id === teamId);
    if (!team) {
      return this.errorResult(`Team not found: ${teamId}`);
    }

    const member = team.members.find((m) => m.id === memberId);
    if (!member) {
      return this.errorResult(
        `Member not found: ${memberId} in team "${team.name}"`,
      );
    }

    const { TITLE_MAX_CHARS, DESCRIPTION_MAX_CHARS } = MCP_SERVER_CONSTANTS.ASSIGN_TASK;
    const body = {
      type: 'delegate',
      owner: 'agent',
      target: member.sessionName,
      title: task.split('\n')[0].slice(0, TITLE_MAX_CHARS),
      description: task.slice(0, DESCRIPTION_MAX_CHARS),
      briefMarkdown: task,
      metadata: { source: 'mcp', teamId: team.id, memberId: member.id },
    };

    let response: Response;
    try {
      response = await this.backendFetch('/api/task-pool/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (err) {
      return this.errorResult(this.notReachable(err));
    }
    const payload = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      error?: string;
      errors?: string[];
      data?: { workItemId?: string; id?: string };
    };
    if (!response.ok || payload.success === false) {
      const reason = payload.error ?? payload.errors?.join('; ') ?? `HTTP ${response.status}`;
      return this.errorResult(`Could not create the WorkItem: ${reason}`);
    }

    return this.successResult({
      message: `Task assigned to ${member.name} (${member.role}) in team "${team.name}"`,
      workItemId: payload.data?.workItemId ?? payload.data?.id,
      agentSessionName: member.sessionName,
      agentStatus: member.agentStatus,
      task,
    });
  }

  /**
   * Handle crewly_get_status: get status for teams/agents.
   *
   * @param args - Optional { teamId, memberId } filters
   * @returns Status information
   */
  private async handleGetStatus(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const teams = await this.storage.getTeams();
    const teamId = args.teamId as string | undefined;
    const memberId = args.memberId as string | undefined;

    if (teamId) {
      const team = teams.find((t) => t.id === teamId);
      if (!team) {
        return this.errorResult(`Team not found: ${teamId}`);
      }

      if (memberId) {
        const member = team.members.find((m) => m.id === memberId);
        if (!member) {
          return this.errorResult(
            `Member not found: ${memberId} in team "${team.name}"`,
          );
        }

        return this.successResult({
          team: { id: team.id, name: team.name },
          member: this.formatMember(member, {
            includeRuntime: true,
            includeTickets: true,
          }),
        });
      }

      return this.successResult({
        team: {
          id: team.id,
          name: team.name,
          memberCount: team.members.length,
        },
        members: team.members.map((m) => this.formatMember(m)),
      });
    }

    // Summary of all teams
    const summary = teams.map((t) => ({
      id: t.id,
      name: t.name,
      memberCount: t.members.length,
      activeCount: t.members.filter((m) => m.agentStatus === 'active').length,
      workingCount: t.members.filter((m) => m.workingStatus === 'in_progress')
        .length,
    }));

    return this.successResult({ teams: summary, totalTeams: teams.length });
  }

  /**
   * Handle crewly_recall_memory: search team memory/knowledge.
   *
   * @param args - { query, agentId?, projectPath?, scope? }
   * @returns Search results
   */
  private async handleRecallMemory(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const query = args.query as string;
    if (!query) {
      return this.errorResult('query is required');
    }

    const agentId = (args.agentId as string) || 'mcp-client';
    const projectPath = args.projectPath as string | undefined;
    const scope = (args.scope as 'agent' | 'project' | 'both') || 'both';
    const capability =
      typeof args['capability'] === 'string' ? (args['capability'] as string) : undefined;

    const result = await this.memory.recall({
      agentId,
      context: query,
      scope,
      projectPath,
      capability,
    });

    return this.successResult({
      query,
      agentMemories: result.agentMemories,
      projectMemories: result.projectMemories,
      // taskHistory present only when caller passed `capability` — the
      // orchestrator reads this to decide who to delegate to.
      taskHistory: result.taskHistory,
      combined: result.combined,
    });
  }

  /**
   * Handle crewly_send_message: deliver a message to an agent's session, or
   * to the orchestrator when no agent is named.
   *
   * Until 2026-12-20 this returned "queued" without sending anything. It now
   * goes through the backend's own delivery (`POST /api/terminal/:session/write`
   * in message mode), so a busy or stopped agent gets it from its queue.
   *
   * @param args - { message, to?, teamId? } — `to` is an agent's name or session name
   * @returns Whether it was delivered now or queued
   */
  private async handleSendMessage(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) {
      return this.errorResult('message is required');
    }

    const to = typeof args.to === 'string' ? args.to.trim() : '';
    const agent = to
      ? await this.resolveAgent(to, typeof args.teamId === 'string' ? args.teamId : undefined)
      : { sessionName: ORCHESTRATOR_SESSION_NAME, name: 'the orchestrator', teamName: null };
    if (typeof agent === 'string') return this.errorResult(agent);

    let response: Response;
    try {
      response = await this.backendFetch(`/api/terminal/${encodeURIComponent(agent.sessionName)}/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: `${MCP_SERVER_CONSTANTS.OWNER_MESSAGE_PREFIX} ${message}`, mode: 'message' }),
      });
    } catch (err) {
      return this.errorResult(this.notReachable(err));
    }
    const payload = (await response.json().catch(() => ({}))) as { success?: boolean; error?: string; queued?: boolean; message?: string };
    if (!response.ok || payload.success === false) {
      return this.errorResult(`Could not send the message to ${agent.name}: ${payload.error ?? `HTTP ${response.status}`}`);
    }
    const queued = payload.queued === true || response.status === 202;
    return this.successResult({
      delivered: !queued,
      queued,
      to: agent.name,
      team: agent.teamName,
      agentSessionName: agent.sessionName,
      note: queued
        ? payload.message ?? 'The agent is busy or not running. The message is queued and is delivered when the agent can take it.'
        : 'Delivered. Read the reply with crewly_get_agent_output.',
    });
  }

  /**
   * Handle crewly_get_agent_output: the last lines an agent's session shows.
   *
   * @param args - { agent, teamId?, lines? } — `agent` is a name or session name
   * @returns The text, without terminal control codes, capped in size
   */
  private async handleGetAgentOutput(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const who = typeof args.agent === 'string' ? args.agent.trim() : '';
    if (!who) return this.errorResult('agent is required (an agent\'s name or session name)');
    const agent = await this.resolveAgent(who, typeof args.teamId === 'string' ? args.teamId : undefined);
    if (typeof agent === 'string') return this.errorResult(agent);

    const { DEFAULT_LINES, MAX_LINES, MAX_CHARS } = MCP_SERVER_CONSTANTS.AGENT_OUTPUT;
    const asked = Number(args.lines);
    const lines = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), MAX_LINES) : DEFAULT_LINES;

    let response: Response;
    try {
      response = await this.backendFetch(`/api/terminal/${encodeURIComponent(agent.sessionName)}/output?lines=${lines}`);
    } catch (err) {
      return this.errorResult(this.notReachable(err));
    }
    const payload = (await response.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { output?: string } };
    if (response.status === 404) {
      return this.successResult({ agent: agent.name, team: agent.teamName, running: false, output: '', note: `${agent.name} has no running session, so there is nothing to read.` });
    }
    if (!response.ok || payload.success === false) {
      return this.errorResult(`Could not read ${agent.name}'s output: ${payload.error ?? `HTTP ${response.status}`}`);
    }
    const clean = stripAnsiCodes(payload.data?.output ?? '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trimEnd();
    const truncated = clean.length > MAX_CHARS;
    return this.successResult({
      agent: agent.name,
      team: agent.teamName,
      running: true,
      lines,
      truncated,
      output: truncated ? clean.slice(clean.length - MAX_CHARS) : clean,
    });
  }

  // ========================= Backend access =========================

  /**
   * Find the agent a tool call names.
   *
   * @param who - Session name, or the agent's name (case does not matter)
   * @param teamId - Narrows a name to one team
   * @returns The agent, or a message saying why none was chosen
   */
  private async resolveAgent(who: string, teamId?: string): Promise<ResolvedAgent | string> {
    if (who === ORCHESTRATOR_SESSION_NAME || /^(orc|orchestrator)$/i.test(who)) {
      return { sessionName: ORCHESTRATOR_SESSION_NAME, name: 'the orchestrator', teamName: null };
    }
    const teams = (await this.storage.getTeams()).filter((t) => !teamId || t.id === teamId);
    if (teamId && teams.length === 0) return `Team not found: ${teamId}`;
    const all = teams.flatMap((team) => team.members.map((member) => ({ team, member })));
    const bySession = all.find(({ member }) => member.sessionName === who);
    if (bySession) return { sessionName: bySession.member.sessionName, name: bySession.member.name, teamName: bySession.team.name };

    const wanted = who.toLowerCase();
    const byName = all.filter(({ member }) => member.name.toLowerCase() === wanted && member.sessionName);
    if (byName.length === 1) {
      return { sessionName: byName[0].member.sessionName, name: byName[0].member.name, teamName: byName[0].team.name };
    }
    if (byName.length > 1) {
      const choices = byName.map(({ team, member }) => `${member.name} in "${team.name}" (${member.sessionName})`).join('; ');
      return `More than one agent is called "${who}": ${choices}. Pass the session name, or teamId.`;
    }
    return `No agent called "${who}". Use crewly_get_teams to see agents and their session names.`;
  }

  /**
   * Call the local backend. When nothing answers and this server may start
   * the backend, it starts it once and asks again.
   *
   * @param apiPath - Path from the backend's root, e.g. `/api/task-pool/add`
   * @param init - Request options
   * @returns The response
   * @throws When the backend cannot be reached (also after starting it)
   */
  private async backendFetch(apiPath: string, init?: RequestInit): Promise<Response> {
    const url = `${getLocalApiBaseUrl()}${apiPath}`;
    try {
      return await this.fetchImpl(url, init);
    } catch (firstError) {
      if (!this.ensureBackend) throw firstError;
      this.startingBackend ??= this.ensureBackend().finally(() => {
        this.startingBackend = null;
      });
      await this.startingBackend;
      return this.fetchImpl(url, init);
    }
  }

  /**
   * The message for a backend that could not be reached.
   *
   * @param err - What the request (or the start) failed with
   * @returns Message for the caller
   */
  private notReachable(err: unknown): string {
    const reason = err instanceof Error ? err.message : String(err);
    return brand`Crewly backend is not reachable (${reason}). Run \`crewly start\` and try again.`;
  }

  /**
   * Runs one of the workflow tools (`mcp-workflow-tools.ts`) against the
   * local backend and turns its outcome into a tool result.
   *
   * @param run - The tool to run
   * @returns Its data, or its error
   */
  private async workflowTool(run: (tools: McpWorkflowTools) => Promise<WorkflowToolOutcome>): Promise<ToolResult> {
    let outcome: WorkflowToolOutcome;
    try {
      outcome = await run(new McpWorkflowTools({ fetch: (apiPath, init) => this.backendFetch(apiPath, init) }));
    } catch (err) {
      return this.errorResult(this.notReachable(err));
    }
    return outcome.ok ? this.successResult(outcome.data) : this.errorResult(outcome.error);
  }

  /**
   * Runs one of the inbox tools (`mcp-inbox-tools.ts`) against the local
   * backend and turns its outcome into a tool result.
   *
   * @param run - The tool to run
   * @returns Its data, or its error
   */
  private async inboxTool(run: (tools: McpInboxTools) => Promise<InboxToolOutcome>): Promise<ToolResult> {
    let outcome: InboxToolOutcome;
    try {
      outcome = await run(
        new McpInboxTools({
          fetch: (apiPath, init) => this.backendFetch(apiPath, init),
          ownerToken: () => readExistingApiToken(),
          agentSession: () => process.env.CREWLY_SESSION_NAME?.trim() || undefined,
        }),
      );
    } catch (err) {
      return this.errorResult(this.notReachable(err));
    }
    return outcome.ok ? this.successResult(outcome.data) : this.errorResult(outcome.error);
  }

  // ========================= Helpers =========================

  // ========================= Credential handlers =========================

  /**
   * Handle crewly_credential_list: return credential metadata (no values).
   */
  private async handleCredentialList(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const type = args.type as 'api-key' | 'google-oauth' | undefined;
    const provider = args.provider as string | undefined;

    const store = getCredentialStoreService();
    let credentials = await store.listCredentials();

    if (type) credentials = credentials.filter((c) => c.type === type);
    if (provider) credentials = credentials.filter((c) => c.provider === provider);

    return this.successResult(
      credentials.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type,
        provider: c.provider,
        helper: c.helper,
        scopes: c.scopes,
        accountEmail: c.accountEmail,
        status: c.status,
        createdAt: c.createdAt,
        lastUsedAt: c.lastUsedAt,
        expiresAt: c.expiresAt,
      })),
    );
  }

  /**
   * Handle crewly_credential_add_api_key: store an API key.
   */
  private async handleCredentialAddApiKey(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const name = args.name as string;
    const provider = args.provider as string;
    const value = args.value as string;

    if (!name || !provider || !value) {
      return this.errorResult('name, provider, and value are required');
    }

    const cred = await getCredentialStoreService().addApiKey({ name, provider, value });
    return this.successResult({
      id: cred.id,
      name: cred.name,
      provider: cred.provider,
      type: cred.type,
      createdAt: cred.createdAt,
    });
  }

  /**
   * Handle crewly_credential_oauth_import_gemini_cli: capture the current
   * gemini-cli-workspace extension login into an encrypted Crewly credential.
   */
  private async handleCredentialImportGeminiCli(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const name = args.name as string;
    if (!name) {
      return this.errorResult('name is required');
    }

    try {
      const payload = await this.getGeminiCliHelper().captureFromFile();
      const cred = await getCredentialStoreService().addOAuth({
        name,
        provider: 'google',
        helper: 'gemini-cli-workspace',
        payload,
      });
      return this.successResult({
        id: cred.id,
        name: cred.name,
        accountEmail: cred.accountEmail,
        scopes: cred.scopes,
        type: cred.type,
        helper: cred.helper,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.errorResult(message);
    }
  }

  /**
   * Handle crewly_credential_clear_gemini_cli_file: delete the extension's
   * cached token file so the next extension login captures a fresh account.
   */
  private async handleCredentialClearGeminiCliFile(): Promise<ToolResult> {
    await this.getGeminiCliHelper().clearExtensionFile();
    return this.successResult({ cleared: true });
  }

  /**
   * Handle crewly_credential_delete: remove a credential.
   */
  private async handleCredentialDelete(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const id = args.id as string;
    if (!id) return this.errorResult('id is required');
    try {
      await getCredentialStoreService().deleteCredential(id);
      return this.successResult({ deleted: true, id });
    } catch (err) {
      return this.errorResult(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Handle crewly_execute_skill: run a skill with optional credential bindings.
   */
  private async handleExecuteSkill(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const skillId = args.skillId as string;
    if (!skillId) return this.errorResult('skillId is required');

    const credentialBindings = args.credentialBindings as
      | Record<string, string>
      | undefined;

    const context: SkillExecutionContext = {
      agentId: (args.agentId as string) || 'mcp-agent',
      roleId: (args.roleId as string) || 'default',
      userInput: args.userInput as string | undefined,
      credentialBindings,
    };

    try {
      const result = await getSkillExecutorService().executeSkill(skillId, context);
      return this.successResult({
        success: result.success,
        output: result.output,
        error: result.error,
        durationMs: result.durationMs,
      });
    } catch (err) {
      return this.errorResult(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Create a success result with JSON-serialized content.
   *
   * @param data - Data to serialize as the result
   * @returns ToolResult with text content
   */
  private successResult(data: unknown): ToolResult {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
  }

  /**
   * Create an error result.
   *
   * @param message - Error message
   * @returns ToolResult with isError flag
   */
  private errorResult(message: string): ToolResult {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
      isError: true,
    };
  }

  // ========================= Lifecycle =========================

  /**
   * Start the MCP server on stdio transport.
   *
   * This connects stdin/stdout for MCP protocol communication.
   * The process will stay alive until the client disconnects.
   */
  async start(): Promise<void> {
    await this.ensureInitialized();
    if (!this.server || !this.stdioTransportCtor) {
      throw new Error('MCP server is not initialized');
    }
    this.transport = new this.stdioTransportCtor();
    await this.server.connect(this.transport);
  }

  /**
   * Stop the MCP server and clean up resources.
   */
  async stop(): Promise<void> {
    if (this.server) {
      await this.server.close();
    }
    this.transport = null;
  }

  /**
   * Get the underlying MCP Server instance (for testing).
   *
   * @returns The Server instance
   */
  getServer(): any {
    return this.server;
  }
}
