# Crewly Plugin: design spec (2026-12-19)

Status: draft for review. Owner decision D-480 (Steve, 2026-12-19): library items that only work inside Crewly become **Crewly Plugins**, which can carry a UI sidecar and be customised. Everything else becomes a plain **skill** that installs without Crewly (a separate piece of work, not in this spec).

No product code is in the PR that carries this file. Every statement about existing code names the file it was read in.

## 0. Summary of the recommendations

| # | Question | Recommendation |
|---|---|---|
| 1 | Manifest | One `plugin.json` per plugin folder; skills stay ordinary skill folders inside it. Video = one plugin (3 skills). RedNote = one plugin (2 skills). |
| 2 | UI sidecar | Reuse Crewly Apps (hosting, data, comments, wake). A plugin's `ui/` folder is published as an app owned by the plugin. No new hosting in slice 1. |
| 3 | Customisation | Settings (typed, in `settings.schema.json`) and prompt overrides, stored outside the install folder so an update never touches them. UI customisation is later. |
| 4 | Install / update / remove | New registry item type `plugin`. Its skills install to the same path as today, so nothing already installed moves or breaks. Existing installs are adopted, not reinstalled. |
| 5 | `backend/src/services/plugin/` | No consumer in this repo. Rename the type (it collides with the new meaning); do not delete it. |
| 6 | Security | Official plugins only at first. Permissions are declared and shown at install. The sidecar never runs on the localhost origin. |
| 7 | First slice | `video-studio` with a "clip board" sidecar, in 7 PR-sized tickets (section 9). |

## 1. Manifest and folder layout

### 1.1 What exists today

- A skill is a folder under `config/skills/agent/marketplace/<id>/` with `SKILL.md` front matter, or a `skill.json` (e.g. `config/skills/agent/marketplace/xhs-downloader/skill.json`, which has `promptFile`, `execution.script`, `triggers`, `assignableRoles`).
- The public registry is `config/skills/registry.json`. Each entry has `id`, `type: "skill"`, `version`, `source`, `assets.archive`, and `metadata.{skillType, triggers, files, assignableRoles}` (read for `rednote-reader` and `ai-studio`).
- An installed item lives in `~/.crewly/marketplace/skills/<id>/` and is recorded in `~/.crewly/marketplace/manifest.json` as an `InstalledItemRecord` (`backend/src/types/marketplace.types.ts`; file name from `MARKETPLACE_CONSTANTS.MANIFEST_FILE` in `config/constants.ts`). The installer is `backend/src/services/marketplace/marketplace-installer.service.ts`.
- `MarketplaceItemType` is `'skill' | 'model' | 'role' | 'mcp_tool'` (`backend/src/types/marketplace.types.ts` line 6). The CLI knows only `'skill' | 'model' | 'role'` (`cli/src/utils/marketplace.ts` lines 55 and 226-230).

### 1.2 Layout of a plugin (source tree and installed copy)

```
<plugin-id>/
  plugin.json              # the manifest (section 1.3)
  README.md                # shown on the detail page
  skills/
    <skill-id>/            # an unchanged skill folder: SKILL.md or skill.json, execute.sh, helpers
  ui/                      # optional sidecar: a static web app, same shape as a Crewly App (index.html + assets)
  settings.schema.json     # optional: JSON Schema of the user-changeable settings
  prompts/                 # optional: default prompt fragments that a user may override
```

Rules:

1. `plugin.json` is the only required file besides at least one skill under `skills/`.
2. A skill folder inside a plugin is byte-for-byte the folder that exists today. This is what keeps the portable half simple: the same folder can be published as a plain skill with no `plugin.json` around it.
3. Installed layout (see section 4 for why skills keep their path):
   - skills: `~/.crewly/marketplace/skills/<skill-id>/` (unchanged);
   - plugin files (`plugin.json`, `ui/`, `settings.schema.json`, `prompts/`): `~/.crewly/marketplace/plugins/<plugin-id>/`;
   - user data: `~/.crewly/plugin-data/<plugin-id>/` (settings and overrides, section 3).

### 1.3 `plugin.json`: field list

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | `1` | Manifest format version. |
| `id` | string | Same character rules as a skill id (lowercase, digits, `-`). Unique across skills and plugins in the registry. |
| `name`, `description` | string | Shown in app and portal. |
| `version` | semver | Plugin version; independent of its skills' versions. |
| `author`, `license` | string | As in registry entries. |
| `category`, `tags` | string, string[] | As in registry entries. |
| `crewly.minVersion` | semver | Oldest Crewly that can run it. |
| `platforms` | `("darwin"\|"linux"\|"win32")[]` | Where it runs; the library hides it elsewhere. |
| `skills[]` | `{ id, path, version, required }` | Skills bundled. `required: true` means the plugin does not work without it. |
| `requires.skills[]` | skill ids | Skills this plugin uses but does not bundle (e.g. `remote-browser`). Checked at install, never installed silently. |
| `requires.tools[]` | `{ name, check }` | Binaries the plugin needs (`ffmpeg`, `python3`), with a shell check command. Reported, not installed. |
| `ui` | `{ entry, title, icon, placement[] }` or absent | The sidecar (section 2). `placement` is a subset of `["dashboard","portal"]`. |
| `settings` | `{ schema, defaults }` or absent | Path of the schema and defaults file (section 3). |
| `permissions` | object | What the plugin may do (section 6). Shown to the owner at install. |
| `migrates` | `{ fromSkills: [{ id, minVersion }] }` | Existing skill installs this plugin takes over (section 4.3). |

### 1.4 Manifest 1: `video-studio` (complete)

Why this one: `flow-generate-video` needs Crewly in Chrome (its SKILL.md says "Needs Crewly in Chrome to be drivable" and calls `config/skills/agent/remote-browser/execute.sh`), so it is Crewly-only. `video-clip-judge` (`SKILL.md` + `clipkit.py`) and `video-seamless-stitch` (`SKILL.md`, ffmpeg) are pure tools. The three are one pipeline ("keyframes -> clips -> judge -> re-draw -> stitch", stated in the flow-generate-video SKILL.md) and would share one sidecar (a clip board), so they ship as **one plugin**. The two tool skills are *also* publishable as plain skills (the portable half); the plugin then references them by id instead of carrying a second copy (section 1.6).

```json
{
  "schemaVersion": 1,
  "id": "video-studio",
  "name": "Video Studio",
  "description": "Make a short film from AI-generated clips in Google Flow (Veo): keyframes, one clip per pair of keyframes, a judge step per clip with re-draws, and a pixel-matched stitch. Includes a clip board that shows every clip, its verdict and its credit cost.",
  "version": "1.0.0",
  "author": "Crewly Team",
  "license": "MIT",
  "category": "video",
  "tags": ["video", "veo", "flow", "ffmpeg", "browser"],
  "crewly": { "minVersion": "1.49.0" },
  "platforms": ["darwin", "linux", "win32"],
  "skills": [
    { "id": "flow-generate-video",   "path": "skills/flow-generate-video",   "version": "1.0.0", "required": true },
    { "id": "video-clip-judge",      "path": "skills/video-clip-judge",      "version": "1.0.0", "required": true },
    { "id": "video-seamless-stitch", "path": "skills/video-seamless-stitch", "version": "1.0.0", "required": true }
  ],
  "requires": {
    "skills": ["remote-browser"],
    "tools": [
      { "name": "ffmpeg",  "check": "ffmpeg -version" },
      { "name": "python3", "check": "python3 --version" }
    ]
  },
  "ui": {
    "entry": "ui/index.html",
    "title": "Video Studio",
    "icon": "film",
    "placement": ["dashboard", "portal"]
  },
  "settings": {
    "schema": "settings.schema.json",
    "defaults": {
      "flowAccountIndex": 0,
      "model": "veo-3.1-fast",
      "clipSeconds": 8,
      "creditBudgetPerFilm": 100,
      "maxRedrawsPerClip": 2
    }
  },
  "permissions": {
    "agentRoles": ["*"],
    "browser": { "sites": ["https://flow.google.com/*"] },
    "network": [],
    "filesystem": { "read": ["$PROJECT/video/**"], "write": ["$PROJECT/video/**"] },
    "secrets": [],
    "spendsMoney": true,
    "ui": { "appData": ["clips", "films"], "comments": true }
  },
  "migrates": {
    "fromSkills": [
      { "id": "flow-generate-video",   "minVersion": "1.0.0" },
      { "id": "video-clip-judge",      "minVersion": "1.0.0" },
      { "id": "video-seamless-stitch", "minVersion": "1.0.0" }
    ]
  }
}
```

Notes: the model name and credit numbers above are *defaults* the owner can change; the SKILL.md files (not this spec) stay the authority on how credits are spent. `spendsMoney: true` makes the install dialog say so, and keeps the rule "agree the budget with the user first" from the existing SKILL.md.

### 1.5 Manifest 2: `rednote` (complete)

`rednote-reader` (`config/skills/agent/marketplace/rednote-reader/`, version 3.1.0) reads the RedNote iPad app on macOS through the Accessibility API, so it is macOS-only. `xhs-downloader` (`skill.json`, `download.py`, `execute.sh`, `instructions.md`, version 1.0.0) downloads a note's media from a share link with a Python library and is portable. Both serve one job (read and keep RedNote notes), and one sidecar ("saved notes") covers both, so they ship as **one plugin**, macOS-only because of the reader. `xhs-downloader` is also published as a plain skill by the portable work.

```json
{
  "schemaVersion": 1,
  "id": "rednote",
  "name": "RedNote",
  "description": "Read RedNote (小红书) posts from the desktop app without any network request that could put the account at risk, and download the media of a shared note. Includes a saved-notes board.",
  "version": "1.0.0",
  "author": "Crewly Team",
  "license": "MIT",
  "category": "automation",
  "tags": ["rednote", "xiaohongshu", "accessibility", "download", "macos"],
  "crewly": { "minVersion": "1.49.0" },
  "platforms": ["darwin"],
  "skills": [
    { "id": "rednote-reader", "path": "skills/rednote-reader", "version": "3.1.0", "required": true },
    { "id": "xhs-downloader", "path": "skills/xhs-downloader", "version": "1.0.0", "required": false }
  ],
  "requires": {
    "skills": [],
    "tools": [
      { "name": "python3", "check": "python3 --version" },
      { "name": "screencapture", "check": "command -v screencapture" }
    ]
  },
  "ui": {
    "entry": "ui/index.html",
    "title": "RedNote notes",
    "icon": "bookmark",
    "placement": ["dashboard", "portal"]
  },
  "settings": {
    "schema": "settings.schema.json",
    "defaults": {
      "downloadDir": "$PROJECT/rednote/downloads",
      "keepScreenshots": true,
      "readerWindowTitle": "小红书"
    }
  },
  "permissions": {
    "agentRoles": ["generalist", "product-manager", "researcher"],
    "browser": { "sites": [] },
    "network": ["xhslink.com", "www.xiaohongshu.com"],
    "filesystem": { "read": ["$PROJECT/rednote/**"], "write": ["$PROJECT/rednote/**"] },
    "secrets": [],
    "spendsMoney": false,
    "system": ["macos-accessibility", "macos-screen-recording"],
    "ui": { "appData": ["notes"], "comments": true }
  },
  "migrates": {
    "fromSkills": [
      { "id": "rednote-reader", "minVersion": "3.0.0" },
      { "id": "xhs-downloader", "minVersion": "1.0.0" }
    ]
  }
}
```

`assignableRoles` of the two skills differ today (`generalist, product-manager` vs `generalist, researcher`). The plugin's `agentRoles` is the union; each skill still keeps its own list, which the skill catalog enforces.

### 1.6 Other candidates (decision only)

- `computer-use` (`config/skills/agent/marketplace/computer-use/`, `execute.sh` + `SKILL.md`, v2.0.0): macOS desktop control via system APIs. It needs a **settings** surface (allowed apps) more than a sidecar. Make it a plugin with `ui` absent. Manifest follows the same shape as 1.5 with one skill and `platforms: ["darwin"]`; not written out because slice 1 does not include it.
- `ai-studio` (`config/skills/agent/marketplace/ai-studio/`, `SKILL.md` only): drives Chrome through Crewly in Chrome. Crewly-only, no sidecar need. Plugin with one skill, or a plain skill that lists `remote-browser` as a requirement; recommendation: leave it a skill until it needs settings or a UI.
- Rule of thumb for the portable split: an item is a **plugin** only if it needs Crewly itself (Crewly in Chrome, the dashboard, Apps, the team model). A script that only needs `ffmpeg` or Python is a skill.

### 1.7 Where a shared skill lives

When a skill belongs to a plugin *and* is published on its own (`video-clip-judge`), the registry keeps one skill entry. The plugin's `skills[].path` points to a copy during development, but the published archive of the plugin lists the skill by `id` and version only, and the installer fetches it from the skill entry. One copy of truth, no drift. Recommendation: this, over duplicating the folder.

## 2. UI sidecar

### 2.1 Comparison

| | Reuse Crewly Apps | New local sidecar host |
|---|---|---|
| Hosting | Done: `publish-app`, `POST /api/apps/publish` (`specs/2026-10-04-crewly-apps-p2.md` section 1), served from `apps.crewlyai.com` | New static server in the backend, new routes, new origin handling |
| Data store | Done: collections via `/api/apps/:appId/data/...` and the `app-data` skill (`config/skills/agent/core/app-data/`) | New store |
| Comments | Done (`specs/2026-10-05-crewly-apps-comments.md`) | New |
| Agent wake on change | Done: `AppWakeService` (p2 section 5; visitor limits in p3 section 3) | New |
| Injection safety for data read by agents | Done: `sanitizeAppData` (p3 section 4) | New |
| Reaches the portal | Yes, same URL | Needs a Cloud proxy |
| Works without Cloud sign-in | **No** | Yes |
| Can read local files directly | No | Yes |

### 2.2 Recommendation

**Reuse Crewly Apps.** The one reason found not to (needs Cloud sign-in, cannot read local files) is real but acceptable for slice 1: all current plugins drive agents that already require a Crewly Cloud-linked install for messaging, and the sidecar should show what the *agent* records (clips, verdicts, costs), which the agent writes with `app-data`. Reading local files is not needed: the agent writes file paths and small thumbnails as data. A local-only mode is listed under "later" (section 9.2).

### 2.3 How it works

1. **Publish.** On plugin install, the backend publishes `ui/` as an app named after the plugin, through the same service the `publish-app` skill calls (`backend/src/controllers/apps/apps.controller.ts`, `backend/src/services/apps/`). The `appId` is stored in the plugin's installed record. Updating the plugin republishes a new app version (rollback exists: p2 `--rollback`).
2. **Where it shows.**
   - Localhost dashboard: a new "Plugins" page that lists installed plugins and, per plugin, a tab that embeds `https://apps.crewlyai.com/<appId>` in an `<iframe>` (open-link signing as in p3 section 1, minted by the backend, never seen by agents). New files under `frontend/src/pages/` (the Marketplace pages are `Marketplace.tsx`, `MarketplaceDetail.tsx`, `hubs/MarketplaceHub.tsx`); the route goes in `frontend/FEATURE_MAP.md` in the same PR (repo rule in CLAUDE.md).
   - Cloud portal: the same app URL under the portal's marketplace/apps area. Portal code is in `crewly-web` / `crewly-services`, not this repo; slice 1 only needs the app link to open, which the existing Apps card already does.
3. **Talking to agents.** Only through app data and comments, as for any app: the sidecar writes a document (for example `clips/<id>` with `action: "redraw"`), the owner-change wake delivers `[APP CHANGES]` to the owning agent (p2 section 5). The sidecar has **no** direct channel to the backend API or to a terminal. This is the isolation boundary.
4. **Talking to data.** Collections declared in `permissions.ui.appData`. The plugin install rejects a `ui/` bundle that uses other collection names (checked by a static scan of the bundle, same scanner family as the template secret scan in `specs/2026-10-08-app-templates.md`).
5. **Isolation.** The sidecar runs on `apps.crewlyai.com`, a different origin from `localhost`; the dashboard embeds it with `sandbox="allow-scripts allow-same-origin allow-forms"` and no `allow-top-navigation`. It never gets the API token (p2: the token stays with the backend).
6. **Permissions.** A sidecar can do what an app can do and nothing more: read/write its own collections, add comments. It cannot start agents (a visitor never starts a stopped agent: p3 section 3a) and cannot call plugin skills directly.

## 3. Customisation

| What | Mechanism | Stored at | Survives an update? |
|---|---|---|---|
| **Settings** | Values validated against `settings.schema.json`; edited in the plugin's detail page (form generated from the schema). Skills read them from the file whose path is in `CREWLY_PLUGIN_SETTINGS` (new env var set by the skill runner; JSON, defaults merged under user values). | `~/.crewly/plugin-data/<plugin-id>/settings.json` | **Yes.** It is outside the install folder. On update, new keys get defaults; keys no longer in the schema are kept in the file but ignored (reported once in the UI); a changed type resets only that key. |
| **Prompt overrides** | A file in `~/.crewly/plugin-data/<plugin-id>/prompts/<name>.md` replaces `prompts/<name>.md` of the plugin. | same folder | **Yes**, the override stays; if the default changed upstream the UI shows "default changed since you edited" with a diff. |
| **Sidecar UI** | Not customisable in slice 1. Later: the owner can fork the plugin's app through the existing "use app template" path (`specs/2026-10-08-app-templates.md`). | n/a | n/a |
| **Per-team values** | Not in slice 1. | n/a | n/a |

Secrets never go in `settings.json` (section 6).

## 4. Install, update, remove

### 4.1 Registry shape

A new `type: "plugin"` entry in `config/skills/registry.json` (and the Cloud registry), next to the skill entries (which stay):

```json
{
  "id": "video-studio",
  "type": "plugin",
  "name": "Video Studio",
  "version": "1.0.0",
  "category": "video",
  "source": "config/plugins/video-studio",
  "assets": { "archive": "config/plugins/video-studio", "checksum": "", "sizeBytes": 0 },
  "metadata": {
    "platforms": ["darwin", "linux", "win32"],
    "includesSkills": ["flow-generate-video", "video-clip-judge", "video-seamless-stitch"],
    "hasUi": true,
    "spendsMoney": true
  }
}
```

The three skill entries stay in the registry with `metadata.partOfPlugin: "video-studio"`. Because of D-478 (an id in the public registry is free), plugins and their skills are free; paid status is not part of this design.

### 4.2 Where the code changes

- Types: add `'plugin'` to `MarketplaceItemType` (`backend/src/types/marketplace.types.ts`) and `InstalledItemRecord.plugin?: string` plus `pluginAppId?: string`.
- **CLI risk, found while reading:** `cli/src/utils/marketplace.ts` `getInstallPath` maps any type that is not `skill` or `model` to `roles` (line 230: `type === 'skill' ? 'skills' : type === 'model' ? 'models' : 'roles'`). An old CLI that meets a `plugin` entry would install it into the roles folder. Mitigation, in order: (1) the CLI change (ticket T1) filters unknown types out of the list; (2) the registry serves `plugin` entries only to clients that send a header or query `?types=skill,plugin` (new clients), so an old CLI never sees them. T1 includes a test that an old-style client list excludes plugins.
- Installer: `marketplace-installer.service.ts` gets `installPlugin()` / `uninstallPlugin()` that call the existing skill install per bundled skill, so every skill still ends in `~/.crewly/marketplace/skills/<id>/` (one place, one catalog refresh through `refreshSkillRegistrations()` in the same file).
- Update: `backend/src/services/marketplace/marketplace-auto-update.service.ts` treats a plugin like a skill (version compare); it updates the plugin as a unit, never one of its skills alone while the plugin is installed.

### 4.3 What happens to people who already have these skills installed

Nothing breaks, by construction:

1. Skill files stay at `~/.crewly/marketplace/skills/<id>/`. Agents, the skill catalog (`skill-discovery.service.ts`) and every saved prompt that mentions the path keep working with no change.
2. The registry keeps the skill entries, so `crewly install flow-generate-video` and the app's skill list work exactly as before.
3. **Adoption.** On first start of a Crewly that knows plugins, or on `crewly install video-studio`, the installer checks `migrates.fromSkills`. For each skill already recorded in `manifest.json` at `minVersion` or later it does **not** reinstall; it writes `plugin: "video-studio"` into that record and installs only the plugin files (`plugins/video-studio/`, settings defaults, sidecar app). If a skill is older than `minVersion`, it is updated first through the normal update path. If the user edited skill files locally (checksum differs), the installer keeps the user's copy, records `modified: true`, and tells the user once.
4. **No automatic install of a plugin.** The plugin appears in the library as "available (you already have 3 of its skills)". A skill-only user gets no new UI until they choose to install the plugin. Rationale: the plugin publishes an app and may ask for permissions; that needs the owner's tap, and an auto-install on update would be a surprise.
5. **Remove.** Uninstalling a plugin removes `plugins/<id>/`, unpublishes the sidecar app, and keeps the user data folder (settings) unless the owner ticks "delete my settings". Its skills are removed only if the record says the plugin installed them (`installedBy: "plugin"`); adopted skills (installed earlier on their own) stay installed as plain skills. So "remove plugin" never takes away something the user had before.
6. **Downgrade path.** An older Crewly that does not know plugins sees the skills in `manifest.json` as normal skills (the new `plugin` field is ignored) and keeps working.

### 4.4 Surfaces

- **App:** Marketplace gets a "Plugins" filter next to the existing two-library split (`frontend/src/pages/Marketplace.tsx`); the detail page lists included skills, permissions, requirements, and the Install / Update / Remove buttons.
- **Cloud portal:** lists plugins from the same registry; install is a request to the connected machine (as for skills today); out of this repo.
- **CLI:** `crewly install <plugin-id>`, `crewly uninstall <plugin-id>`, and `crewly list` shows plugins with their skills; `cli/src/utils/marketplace.ts` and `cli/src/commands/install.ts`.

## 5. Existing code: `backend/src/services/plugin/`

Files: `index.ts`, `plugin.service.ts`, `plugin.types.ts` (+ tests). It defines `CrewlyPlugin { id, name, version, hooks? }` with four in-process hooks (`onAgentBoot`, `onTaskVerify`, `onSkillExecute`, `onDashboardRender`) and a `PluginService` singleton with `registerPlugin`, `unregisterPlugin`, `listPlugins`, and a timeout per handler.

**Consumer check** (grep for `services/plugin`, `PluginService`, `CrewlyPlugin`, `pluginService` over `backend/src`, `cli/src`, `frontend/src`, excluding the folder itself): the only hit is a comment in `backend/src/services/ai/prompt-modules/expert-profile.module.ts` line 39 ("Pro library - checked via PluginService"). No code calls `registerPlugin`; `backend/src/index.ts` does not reference it. The comment suggests the closed-source `crewly-pro` package was meant to register itself; that package is not in this repo, so I **cannot confirm it has no consumer** outside it.

**Recommendation: rename, do not remove, do not reuse as the manifest.**
- Not the manifest: it describes code that runs in the backend process, a different thing from a folder of skills plus a sidecar. Reusing the name for both would make "Crewly Plugin" mean two things.
- Rename `CrewlyPlugin` to `HookExtension` (and `PluginService` to `HookExtensionService`) in a small ticket (T0), keeping a deprecated alias export for one release so an unseen `crewly-pro` import does not break.
- Do not remove: `onDashboardRender` and `onSkillExecute` are plausible extension points for the settings injection in section 3, and the unknown consumer is a risk. Revisit removal when slice 2 is done and nothing uses it.

## 6. Security

Threat model: a plugin brings shell scripts that run as the user, a web bundle that runs in the owner's browser, and settings.

1. **Who may publish.** Slice 1: official plugins only (in `config/plugins/` and the Cloud registry written by Crewly). Third-party plugins are a later decision (Steve question 3). Until then the existing submission service (`backend/src/services/marketplace/marketplace-submission.service.ts`) does not accept `type: plugin`.
2. **Declared permissions.** `permissions` in `plugin.json` is shown in a dialog at install: browser sites, network hosts, folders, system access (accessibility, screen recording), "spends money". A plugin that later asks for more permissions in an update is treated as a new install: the owner must accept again (no silent widening).
3. **Enforcement honesty.** Skill scripts are shell run by the agent; Crewly cannot sandbox them today. In slice 1 `permissions` is a **disclosure and review gate**, not a sandbox: it is checked in code review of official plugins and by a static lint in the build (`plugin.json` validator, T1) for obvious mismatches (a script that names a host not in `network`). The spec must not claim more. Real enforcement (per-plugin sandbox profile) is "later".
4. **Sidecar code.** Runs on the Apps origin, sandboxed iframe, no API token, data only through its declared collections; bundles are scanned at publish for secrets and personal data, as for app templates (`specs/2026-10-08-app-templates.md`, the scan on draft creation). Data an agent reads from the sidecar is sanitised (p3 section 4, `sanitizeAppData`) so a visitor or a compromised sidecar cannot inject agent commands.
5. **Secrets.** `settings.json` is plain JSON and must hold no secrets; the schema validator rejects keys named like `*token*`, `*secret*`, `*password*`, `*apiKey*`. A plugin that needs a credential declares it under `permissions.secrets` and reads it from the existing credential store (the connector grants), never from the sidecar and never from the plugin folder.
6. **Update integrity.** The registry entry carries a checksum (field exists today as `assets.checksum`, often empty in `config/skills/registry.json`); for plugins it must be set and verified at install. Slice 1 requirement.
7. **Dangerous actions.** A plugin never gets approval power: spending, posting or deleting on the owner's behalf still needs the owner's card, as in the team norm on owner approval. `spendsMoney: true` only changes the wording of the install dialog.

## 7. Open points that are Steve's (sent to Sam, with a recommendation)

1. **Name in the app and portal.** "Crewly Plugins" as a library tab beside "Skills"? Recommend: yes, one library with two tabs.
2. **Cloud sign-in for sidecars.** Slice 1 sidecars need a signed-in Cloud account (they are Apps). OK to ship that way? Recommend: yes; local-only hosting is a follow-up.
3. **Third-party plugins.** Allowed at launch? Recommend: no, official only, until the enforcement in section 6.3 exists.
4. **Are plugins free?** Under D-478 the library items are free. Recommend: plugins are free; any paid line is decided separately.
5. **First plugin.** Recommend `video-studio` (clear pipeline, a sidecar that shows value at once). The alternative is `rednote`, macOS-only.

## 8. Existing-code map (for the builders)

| Concern | File |
|---|---|
| Item types, installed record | `backend/src/types/marketplace.types.ts` |
| Registry load, free/premium precedence | `backend/src/services/marketplace/marketplace.service.ts`, `backend/src/controllers/marketplace/marketplace.controller.ts` |
| Install, uninstall, skill refresh, manifest | `backend/src/services/marketplace/marketplace-installer.service.ts` |
| Auto-update | `backend/src/services/marketplace/marketplace-auto-update.service.ts` |
| CLI install paths and registry fetch | `cli/src/utils/marketplace.ts`, `cli/src/commands/install.ts` |
| App publish, data, comments, wake | `backend/src/controllers/apps/apps.controller.ts`, `backend/src/services/apps/`, the three Apps specs |
| Agent skills for apps | `config/skills/agent/core/publish-app/`, `config/skills/agent/core/app-data/` |
| Hook extension (existing "plugin") | `backend/src/services/plugin/` |
| UI | `frontend/src/pages/Marketplace.tsx`, `MarketplaceDetail.tsx`, `hubs/MarketplaceHub.tsx`, `frontend/FEATURE_MAP.md` |

## 9. First slice and what is left

### 9.1 Slice 1: one real plugin (`video-studio`) with a working sidecar

Each ticket is one PR, in this order. Acceptance is testable without more design.

- **T0. Rename the hook type.** `CrewlyPlugin` -> `HookExtension`, `PluginService` -> `HookExtensionService`, deprecated aliases kept. Done when: build and the existing plugin tests pass unchanged apart from names.
- **T1. Types, validator, registry filter.** Add `'plugin'` to `MarketplaceItemType`, the `plugin.json` TypeScript type and a validator (schema version, ids, skill paths exist, permissions shape, secrets-key rule). Make the CLI and the app list ignore unknown types; the registry endpoint serves plugin entries only to clients that ask for them. Done when: tests prove an old-style list contains no plugin and the validator rejects each bad field.
- **T2. Installer.** `installPlugin` / `uninstallPlugin`, adoption of already-installed skills (4.3 steps 3-5), `plugin`/`installedBy`/`modified` fields in the manifest record, checksum verification. Done when: tests cover fresh install, adopt, modified skill kept, uninstall of a plugin-installed skill, uninstall that keeps an adopted skill.
- **T3. Settings.** Schema validation, store under `plugin-data/`, `CREWLY_PLUGIN_SETTINGS` injected by the skill runner, API routes to read and write, update merge rules (section 3). Done when: tests cover defaults merge, removed key, changed type, and survival across `installPlugin` of a new version.
- **T4. Sidecar publish.** On install, publish `ui/` as an app and store `pluginAppId`; republish on update; unpublish on remove; collection-name scan. Done when: a test with a mocked Apps service proves the three calls and the rejected bundle.
- **T5. Dashboard.** Plugins page, plugin tab with the iframe (sandbox attributes as in 2.3), settings form from the schema, install dialog with permissions, `frontend/FEATURE_MAP.md` row, component tests; pictures at phone and desktop width (team norm on UI hand-in).
- **T6. The `video-studio` plugin.** `config/plugins/video-studio/` with `plugin.json` (1.4), `settings.schema.json`, the three skill folders, and the clip-board `ui/` (list of clips, verdict, credits, a "re-draw" request that writes a document); registry entries (plugin + `partOfPlugin` marks on the skills). Done when: install on a throwaway home shows the plugin, the sidecar loads, an agent-written clip document appears, a re-draw click wakes the agent with sanitised data.
- **T7. Upgrade-path test.** An end-to-end test: a home with the three skills installed at the shipped version, install the plugin, confirm file paths unchanged, catalog unchanged, uninstall plugin leaves the skills. This is the "nothing may break" proof.

Cross-repo work (out of this PR series): the Cloud registry listing plugins and the portal page (`crewly-services`, `crewly-web`).

### 9.2 Later

- Third-party plugins: submission review, signing, per-plugin sandbox profiles (real enforcement of `permissions`).
- Local-only sidecar host for users without Cloud sign-in, and reading local files from the sidecar.
- UI customisation (fork a plugin's app), per-team settings.
- More plugins: `rednote` (1.5), `computer-use` (settings only), others as the portable split decides.
- Removal of the hook extension code, if nothing uses it after slice 2.
- Paid plugins, if the owner ever wants them.
