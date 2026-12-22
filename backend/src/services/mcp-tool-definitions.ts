/**
 * MCP Tool Definitions
 *
 * JSON Schema definitions for every tool exposed by the Crewly MCP server.
 * Extracted from `mcp-server.ts` so that the server module can stay focused
 * on routing + lifecycle, while tool contracts live on their own.
 *
 * Each entry describes the tool's public shape: `name`, `description`, and
 * `inputSchema`. The server advertises these verbatim in response to the
 * MCP `tools/list` request and uses the `name` to dispatch `tools/call`.
 *
 * @module services/mcp-tool-definitions
 */

/**
 * MCP tool definitions for Crewly capabilities.
 * Each tool has a name, description, and JSON Schema for its input.
 */
export const TOOL_DEFINITIONS = [
  {
    name: 'crewly_get_teams',
    description:
      'List all Crewly teams and their members with current status. ' +
      'Returns team names, member roles, agent status, and working status.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        teamId: {
          type: 'string',
          description: 'Optional: filter to a specific team by ID',
        },
      },
    },
  },
  {
    name: 'crewly_create_team',
    description:
      'Create a new Crewly team with the specified members. ' +
      'Each member needs a name, role, and runtime type.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: {
          type: 'string',
          description: 'Team name (e.g. "Backend Squad")',
        },
        description: {
          type: 'string',
          description: 'Optional team description',
        },
        members: {
          type: 'array',
          description: 'Array of team members to create',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Member name' },
              role: {
                type: 'string',
                description: 'Member role (developer, qa, product-manager, designer, etc.)',
              },
              runtimeType: {
                type: 'string',
                enum: ['claude-code', 'gemini-cli', 'codex-cli', 'opencode-cli', 'antigravity-cli', 'crewly-agent'],
                description: 'AI runtime to use (default: claude-code)',
              },
            },
            required: ['name', 'role'],
          },
        },
      },
      required: ['name', 'members'],
    },
  },
  {
    name: 'crewly_assign_task',
    description:
      'Give a task to a specific agent. Creates a WorkItem in the Crewly ' +
      'task pool (through the running backend) that is dispatched to the ' +
      'agent; returns its workItemId.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        teamId: {
          type: 'string',
          description: 'ID of the team the agent belongs to',
        },
        memberId: {
          type: 'string',
          description: 'ID of the member to assign the task to',
        },
        task: {
          type: 'string',
          description: 'Task description/instructions for the agent',
        },
      },
      required: ['teamId', 'memberId', 'task'],
    },
  },
  {
    name: 'crewly_get_status',
    description:
      'Get the current status of a specific team or agent. Returns agent ' +
      'status (active/inactive), working status (idle/in_progress), and ' +
      'runtime type.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        teamId: {
          type: 'string',
          description: 'Optional: filter to a specific team',
        },
        memberId: {
          type: 'string',
          description: 'Optional: filter to a specific member within a team',
        },
      },
    },
  },
  {
    name: 'crewly_recall_memory',
    description:
      'Search team memory and knowledge base for relevant information. ' +
      'Uses keyword and semantic matching to find stored learnings, ' +
      'patterns, decisions, and documents. Pass `capability` to ask ' +
      'specifically "which team members have demonstrated <capability>?" ' +
      '(e.g. `gmail:read`, `oauth:gmail`, `slack:post`) — the answer is ' +
      'returned both as structured `taskHistory[]` and as a ' +
      '"### Capability Routing" section in `combined`, ranked by recency.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: {
          type: 'string',
          description: 'Search query for the memory/knowledge system',
        },
        agentId: {
          type: 'string',
          description: 'Optional: agent ID to scope the recall',
        },
        projectPath: {
          type: 'string',
          description: 'Optional: project path to scope the recall',
        },
        scope: {
          type: 'string',
          enum: ['agent', 'project', 'both'],
          description: 'Memory scope to search (default: both)',
        },
        capability: {
          type: 'string',
          description:
            'Optional: canonical capability string (`<category>:<resource>`, ' +
            'e.g. `gmail:read`) to query the task-history ledger. When set, ' +
            'recall returns the members who have completed tasks exercising ' +
            'this capability, sorted most-recent first.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'crewly_send_message',
    description:
      'Send a message to a Crewly agent, as the owner. Name the agent with `to` (its name, e.g. "Ella", or its session name); ' +
      'without `to` the message goes to the orchestrator. A busy or stopped agent receives it from its queue. ' +
      'Read the reply with crewly_get_agent_output. For a piece of work to be tracked, use crewly_assign_task instead.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        message: {
          type: 'string',
          description: 'Message content to send',
        },
        to: {
          type: 'string',
          description: 'Optional: the agent\'s name or session name (from crewly_get_teams). Omit for the orchestrator.',
        },
        teamId: {
          type: 'string',
          description: 'Optional: the team, when two agents share a name',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'crewly_list_workflows',
    description:
      'List the Crewly workflows on this machine. A workflow says how several agents work together on one job ' +
      '(who plans, who builds, who reviews, and the bar the work must pass).',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'crewly_run_workflow',
    description:
      'Run a Crewly workflow with a team of agents. Call it first without `teamId` and without `confirm`: nothing is started, ' +
      'and the answer lists the inputs the workflow asks for, the teams that can run it now, and the team Crewly would make for it ' +
      'from the coding tools signed in on this machine. Show that to the owner. Then call again with `teamId` to use a team they have, ' +
      'or with `confirm: true` to make and start the new team. Making a team starts agent sessions that use the owner\'s own logins, ' +
      'so never pass `confirm: true` before the owner has agreed. A team made this way is stopped when the run is over.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        workflow: { type: 'string', description: 'Workflow id (from crewly_list_workflows)' },
        inputs: { type: 'object', description: 'Values for the workflow\'s inputs, by input id' },
        teamId: { type: 'string', description: 'Optional: run it on this team' },
        confirm: { type: 'boolean', description: 'Optional: true once the owner agreed to the team Crewly would make' },
        projectPath: { type: 'string', description: 'Optional: folder the new team works in (default: the folder this session runs in)' },
        maxSessions: { type: 'number', description: 'Optional: most agent sessions a new team may start (default 3)' },
      },
      required: ['workflow'],
    },
  },
  {
    name: 'crewly_get_run',
    description:
      'Where a workflow run is: its state, each step, and the tasks under it. Without `runId` it lists the latest runs.',
    inputSchema: {
      type: 'object' as const,
      properties: { runId: { type: 'string', description: 'Optional: the run (from crewly_run_workflow)' } },
    },
  },
  {
    name: 'crewly_stop_run',
    description:
      'Stop a workflow run: its request is cancelled. A team that was made for the run has its agents stopped; a team the owner already had is left running.',
    inputSchema: {
      type: 'object' as const,
      properties: { runId: { type: 'string', description: 'The run to stop' } },
      required: ['runId'],
    },
  },
  {
    name: 'crewly_inbox',
    description:
      'What is waiting for the owner in Crewly: decisions agents asked and are waiting on (with their options), workflow runs that finished or are stuck, ' +
      'and agents that cannot work. Crewly cannot interrupt this session, so call this while work you handed over is running, and tell the owner what it returns.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        runId: { type: 'string', description: 'Optional: only this workflow run and its team' },
        teamId: { type: 'string', description: 'Optional: only this team' },
      },
    },
  },
  {
    name: 'crewly_answer',
    description:
      'Pass the owner\'s choice on a decision (from crewly_inbox) to the agent that asked. Only call it with the option the owner picked in this conversation: ' +
      'never choose for them, and never to move work along. Some decisions approve a deploy, a payment or a message to other people.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        decisionId: { type: 'string', description: 'The decision id, e.g. "D-12"' },
        option: { type: 'string', description: 'The key of the option the owner chose' },
      },
      required: ['decisionId', 'option'],
    },
  },
  {
    name: 'crewly_get_agent_output',
    description:
      'Read the last lines a Crewly agent\'s session shows: what it is doing now or what it answered. ' +
      'Returns plain text (no terminal control codes), newest at the end.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        agent: {
          type: 'string',
          description: 'The agent\'s name or session name (from crewly_get_teams); "orchestrator" for the orchestrator',
        },
        teamId: {
          type: 'string',
          description: 'Optional: the team, when two agents share a name',
        },
        lines: {
          type: 'number',
          description: 'Optional: how many lines to read (default 80, at most 400)',
        },
      },
      required: ['agent'],
    },
  },
  // -------------------- Credential management --------------------
  {
    name: 'crewly_credential_list',
    description:
      'List stored credentials (OAuth accounts and API keys). Returns metadata only — actual ' +
      'token / key values are NEVER included. Use this to discover which credentials are ' +
      'available before binding one to a skill execution.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        type: {
          type: 'string',
          enum: ['api-key', 'google-oauth'],
          description: 'Optional: filter by credential type',
        },
        provider: {
          type: 'string',
          description: 'Optional: filter by provider (e.g., "google", "gemini")',
        },
      },
    },
  },
  {
    name: 'crewly_credential_add_api_key',
    description:
      'Add an API key credential to the workspace credential store. Used for services like Gemini ' +
      'API, OpenAI API, etc. that authenticate with a static key. The key is encrypted at rest.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: {
          type: 'string',
          description: 'User-facing name for this credential (e.g., "gemini-main")',
        },
        provider: {
          type: 'string',
          description: 'Provider identifier (e.g., "gemini", "openai", "anthropic")',
        },
        value: {
          type: 'string',
          description: 'The raw API key value',
        },
      },
      required: ['name', 'provider', 'value'],
    },
  },
  {
    name: 'crewly_credential_oauth_import_gemini_cli',
    description:
      'Import a Google OAuth credential from the user\'s currently-active Gemini CLI Workspace ' +
      'extension login. Call this AFTER the user has signed in via ' +
      '`GEMINI_CLI_WORKSPACE_FORCE_FILE_STORAGE=true gemini` and completed the browser auth. ' +
      'Crewly reads the extension\'s token file and saves an encrypted copy. The extension\'s ' +
      'cached file remains so you can verify — call crewly_credential_clear_gemini_cli_file ' +
      'afterwards if you want to prepare for another account.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: {
          type: 'string',
          description:
            'Name for this credential (typically the account email or a nickname like "info-steam-fun")',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'crewly_credential_clear_gemini_cli_file',
    description:
      'Delete the Gemini CLI Workspace extension\'s cached token file. Call after a successful ' +
      'import when preparing to add a different Google account — the extension uses a single-slot ' +
      'cache, so clearing forces the next extension run to re-authenticate.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'crewly_credential_delete',
    description:
      'Permanently delete a credential from the store (removes registry entry and encrypted ' +
      'file). Skills bound to this credential will fail until another credential is provided.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: {
          type: 'string',
          description: 'Credential UUID (e.g., "cred-abc123")',
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'crewly_execute_skill',
    description:
      'Execute a skill and return its output. Pass `credentialBindings` (map of slot name → ' +
      'credential UUID) to tell the skill which credential to use for each of its declared slots. ' +
      'Use crewly_credential_list first to find eligible credential IDs. Output is redacted of ' +
      'any injected secret values.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        skillId: {
          type: 'string',
          description: 'Skill identifier (e.g., "skill-gmail-reader")',
        },
        credentialBindings: {
          type: 'object',
          description:
            'Map of skill slot name → credential UUID. Overrides any default bound to the skill.',
          additionalProperties: { type: 'string' },
        },
        userInput: {
          type: 'string',
          description: 'User-provided input for the skill (optional)',
        },
        agentId: {
          type: 'string',
          description: 'Agent ID for context (default: "mcp-agent")',
        },
        roleId: {
          type: 'string',
          description: 'Role ID for context (default: "default")',
        },
      },
      required: ['skillId'],
    },
  },
] as const;
