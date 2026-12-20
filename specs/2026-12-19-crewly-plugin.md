# Crewly Plugin: design spec (2026-12-19, revision 2)

Status: draft for review. Owner decision D-480 (Steve, 2026-12-19): library items that only work inside Crewly become **Crewly Plugins**, which can carry a UI sidecar and be customised. Everything else becomes a plain **skill** that installs without Crewly (separate work, not in this spec).

No product code is in the PR that carries this file. Every statement about existing code names the file it was read in. Paths without a repo prefix are in `stevehuang0115/crewly`; `services/...` means `stevehuang0115/crewly-services`.

Rule for what is a plugin (Steve): **Crewly-specific means plugin; everything else is a plain skill.** A plugin may have no UI and no settings (both optional).

Settled by Sam, not open: plugins are free (D-478); `video-studio` first, `rednote` second; official plugins only in slice 1.

## 0. Summary of the recommendations

| # | Question | Recommendation |
|---|---|---|
| 1 | Manifest | One `plugin.json`. A plugin folder holds the manifest, `ui/`, `settings.schema.json`, `prompts/`, and optionally `skills/` for skills of its own (1.2a). Library skills stay where skills live today and are referenced by id. Video = one plugin (3 skills); RedNote = one plugin (2 skills). |
| 2 | UI sidecar | Reuse Crewly Apps. The portal embeds it in an iframe (already allowed by the Apps host for the portal origins); the localhost dashboard opens it in its own window in slice 1. |
| 3 | Customisation | Settings and prompt overrides under `~/.crewly/plugin-data/<id>/`, read through a shared helper, not an env var. |
| 4 | Install / update / remove | New registry file only new clients fetch. Adoption happens only when the owner installs the plugin. Edits we cannot detect are kept. |
| 5 | `backend/src/services/plugin/` | No consumer in this repo; rename, do not delete. |
| 6 | Security | Official only; disclosure gate, not a sandbox; sidecar never on the localhost origin. |
| 7 | First slice | `video-studio` with a clip board: 8 tickets T0-T7 in this repo plus T8 in the Cloud repos (section 9). |

## 1. Manifest and folder layout

### 1.1 What exists today

- A skill is a folder under `config/skills/agent/marketplace/<id>/` with `SKILL.md` front matter or a `skill.json` (e.g. `xhs-downloader/skill.json`: `promptFile`, `execution.script`, `triggers`, `assignableRoles`).
- The public registry is `config/skills/registry.json`, fetched from raw.githubusercontent through `PUBLIC_REGISTRY_URL` (`config/constants.ts` line 1432). Each entry has `id`, `type: "skill"`, `version`, `source`, `assets.{archive,checksum,sizeBytes}`, `metadata.{skillType,triggers,files,assignableRoles}`. All 34 entries have an empty `checksum`.
- An installed item lives in `~/.crewly/marketplace/skills/<id>/` and is recorded in `~/.crewly/marketplace/manifest.json` as an `InstalledItemRecord` (`backend/src/types/marketplace.types.ts`; file name `MARKETPLACE_CONSTANTS.MANIFEST_FILE`). Installer: `backend/src/services/marketplace/marketplace-installer.service.ts`.
- `MarketplaceItemType` is `'skill' | 'model' | 'role' | 'mcp_tool'` (`backend/src/types/marketplace.types.ts` line 6). The CLI knows `'skill' | 'model' | 'role'` (`cli/src/utils/marketplace.ts` lines 55, 226-230).

### 1.2 One copy of each skill (decision)

A library skill has exactly one home: `config/skills/agent/marketplace/<id>/` in the repo, `~/.crewly/marketplace/skills/<id>/` installed. A plugin names a library skill by id and version and never holds a copy of it. Reasons: one copy cannot drift; the portable half (plain skills) stays untouched; an already-installed skill needs no move.

### 1.2a Skills that come with the plugin (owner decision, Steve, 2026-12-20)

A plugin may also come with skills of its own, so that installing the plugin is enough to use it, also when a skill is private and in no library.

- **Where.** `skills/<id>/` inside the plugin folder, one folder per skill, each with a `SKILL.md`, `skill.json` or `execute.sh`. The manifest lists it in `skills[]` with `bundled: true`.
- **Both ways must agree.** A `bundled` entry without its folder is refused, and so is a `skills/<id>/` folder the manifest does not list as bundled.
- **Never a second copy of a library skill.** A bundled skill whose id is a library skill id is refused: name the library skill, or give the plugin's own skill another id. Two plugins may each carry a skill with the same text under their own ids.
- **Install.** The folder is part of the plugin's file list and checksum, so it arrives with the plugin. The installer copies it to `~/.crewly/marketplace/skills/<id>/`, the place every skill scanner already reads, and records it with `plugin`, `installedBy: "plugin"`, `bundled: true` and its `contentHash`. The shipped copy stays in the plugin folder (the folder's checksum covers it); agents use the installed copy.
- **A skill with that id is already there.** If this plugin did not install it (the owner's own skill, or another plugin's), it is left as it is and not claimed; the result lists it with the skills kept untouched. If this plugin installed it and it is unedited (`contentHash` matches), an update replaces it; if it was edited, it is kept and marked `modified`.
- **Remove and failure.** Removed with the plugin like any skill it installed, except one the owner edited (its folder differs from the recorded `contentHash`, or the record is `modified`): that one is kept and becomes the owner's own (`plugin`, `installedBy` and `bundled` cleared), and the uninstall message says so. A same-id skill the owner already had, with no install record, shows as `yours_already` in the plugin API. Every bundled `execute.sh` is made executable (0755) after the copy, on install and update. A failed install removes a newly copied skill and puts a replaced one back.
- **Updates.** A bundled skill is updated only with its plugin (it is in no skill registry).

Plugin source and installed folder:

```
config/plugins/<plugin-id>/          ~/.crewly/marketplace/plugins/<plugin-id>/
  plugin.json                          (same files)
  README.md
  ui/                 optional: static web app, Crewly Apps format
  settings.schema.json  optional
  prompts/            optional default prompt fragments
```

User data (never inside the install folder): `~/.crewly/plugin-data/<plugin-id>/` (`settings.json`, `prompts/`).

### 1.3 `plugin.json` fields

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | `1` | Manifest format. |
| `id`, `name`, `description`, `version`, `author`, `license`, `category`, `tags` | | As in registry entries. `id` is unique across skills and plugins. |
| `crewly.minVersion` | semver | Oldest Crewly that can run it. |
| `platforms` | `("darwin"\|"linux"\|"win32")[]` | Only platforms someone ran it on; the library hides it elsewhere. |
| `skills[]` | `{ id, version, required, bundled? }` | Skills used, by id (no path). Without `bundled`: a library skill, installed from its own registry entry. With `bundled: true`: a skill that comes with the plugin in `skills/<id>/` (section 1.2a). `required: true`: the plugin does not work without it. |
| `requires.skills[]` | skill ids | Used but not installed silently (e.g. `remote-browser`). |
| `requires.tools[]` | `{ name, check }` | Binaries needed, with a check command. Reported, not installed. |
| `ui` | `{ entry, title, icon, placement[] }` or absent | Sidecar (section 2). |
| `settings` | `{ schema, defaults }` or absent | Section 3. |
| `permissions` | object | Section 6; shown at install. |
| `migrates.fromSkills[]` | `{ id, minVersion }` | Existing installs this plugin adopts (section 4.3). |

A plugin with `skills` only (no `ui`, no `settings`) is valid.

### 1.4 Manifest 1: `video-studio` (complete)

`flow-generate-video` needs Crewly in Chrome (its SKILL.md calls `config/skills/agent/remote-browser/execute.sh`), so it is Crewly-only. `video-clip-judge` (`SKILL.md`, `clipkit.py`) and `video-seamless-stitch` (`SKILL.md`, ffmpeg) are portable tools. The three form one pipeline (stated in the flow-generate-video SKILL.md) and would share one clip board, so they are **one plugin**. The two portable skills remain plain skills in the library; the plugin references them.

`platforms` is `darwin` only for video-studio: the pipeline has been run on macOS only, so `linux` and `win32` are added when someone runs it there.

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
  "platforms": ["darwin", "linux"],
  "skills": [
    { "id": "flow-generate-video",   "version": "1.0.0", "required": true },
    { "id": "video-clip-judge",      "version": "1.0.0", "required": true },
    { "id": "video-seamless-stitch", "version": "1.0.0", "required": true }
  ],
  "requires": {
    "skills": ["remote-browser"],
    "tools": [
      { "name": "ffmpeg",  "check": "ffmpeg -version" },
      { "name": "python3", "check": "python3 --version" }
    ]
  },
  "ui": { "entry": "ui/index.html", "title": "Video Studio", "icon": "film", "placement": ["dashboard", "portal"] },
  "settings": {
    "schema": "settings.schema.json",
    "defaults": { "flowAccountIndex": 0, "model": "veo-3.1-fast", "clipSeconds": 8, "creditBudgetPerFilm": 100, "maxRedrawsPerClip": 2 }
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

The model name and credit numbers are defaults the owner can change; the SKILL.md files stay the authority on how credits are spent. `spendsMoney: true` changes the wording of the install dialog and keeps the rule "agree the budget first".

### 1.5 Manifest 2: `rednote` (complete)

`rednote-reader` (v3.1.0) reads the RedNote iPad app on macOS through the Accessibility API and `screencapture`, so it is macOS-only. `xhs-downloader` (v1.0.0; `skill.json`, `download.py`, `execute.sh`, `instructions.md`) downloads a note's media from a share link with a Python library and is portable. One job (read and keep RedNote notes), one "saved notes" board: **one plugin**, macOS-only because of the reader.

```json
{
  "schemaVersion": 1,
  "id": "rednote",
  "name": "RedNote",
  "description": "Read RedNote posts from the desktop app without any network request that could put the account at risk, and download the media of a shared note. Includes a saved-notes board.",
  "version": "1.0.0",
  "author": "Crewly Team",
  "license": "MIT",
  "category": "automation",
  "tags": ["rednote", "xiaohongshu", "accessibility", "download", "macos"],
  "crewly": { "minVersion": "1.49.0" },
  "platforms": ["darwin"],
  "skills": [
    { "id": "rednote-reader", "version": "3.1.0", "required": true },
    { "id": "xhs-downloader", "version": "1.0.0", "required": false }
  ],
  "requires": {
    "skills": [],
    "tools": [
      { "name": "python3", "check": "python3 --version" },
      { "name": "screencapture", "check": "command -v screencapture" }
    ]
  },
  "ui": { "entry": "ui/index.html", "title": "RedNote notes", "icon": "bookmark", "placement": ["dashboard", "portal"] },
  "settings": {
    "schema": "settings.schema.json",
    "defaults": { "downloadDir": "$PROJECT/rednote/downloads", "keepScreenshots": true }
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

The two skills' `assignableRoles` differ today (`generalist, product-manager` vs `generalist, researcher`); the plugin's `agentRoles` is the union and each skill keeps its own list.

### 1.6 Other candidates (decision)

Following Steve's rule:
- `computer-use` (v2.0.0, macOS desktop control): Crewly-specific, so a **plugin** with `settings` (allowed apps) and no `ui`, `platforms: ["darwin"]`.
- `ai-studio` (v1.0.0, `SKILL.md` only; drives Chrome through Crewly in Chrome): Crewly-specific, so a **plugin** (after its rewrite) with one skill, no `ui`, no `settings`. This is why a manifest with only `skills` must validate.
- Neither is in slice 1; their manifests follow the shape of 1.5 with one skill.

## 2. UI sidecar

### 2.1 Reuse of Crewly Apps vs a new local host

| | Reuse Crewly Apps | New local host |
|---|---|---|
| Hosting, data, comments, wake, sanitising | Done (`specs/2026-10-04-crewly-apps-p2.md`, `...-p3.md`, `specs/2026-10-05-crewly-apps-comments.md`; `backend/src/controllers/apps/apps.controller.ts`, `backend/src/services/apps/`) | All new |
| Works signed out / offline | No | Yes |
| Reads local files | No | Yes |

Recommendation: **reuse Apps.** The cost is that the sidecar needs a Cloud sign-in; section 4.5 defines what happens without one. (An earlier draft claimed all installs are Cloud-linked. That is not true: local chat works without it. The claim is dropped.)

### 2.2 Can the sidecar be shown in a frame? (checked against the live host and `services/apps`)

Live host: `curl -sI https://apps.crewlyai.com/` returns `X-Frame-Options: DENY` and `frame-ancestors 'none'`. The code (`services/apps/src/shell.routes.ts`, `setPageHeaders`, lines 187-199) keeps that for every page **except** the signed-in owner's shell on `/<appId>`, which is `frameable` and gets `frame-ancestors` set to `PUBLIC.SHELL_FRAME_ANCESTORS` (`services/apps/src/config.ts` line 139: `https://crewlyai.com`, `https://www.crewlyai.com`). So:

- **Cloud portal (crewlyai.com): already works.** The portal origin is an allowed ancestor, and portal and apps host are the same site (`crewlyai.com`), so the `SameSite=Lax` session cookie (`shell.routes.ts` `setSessionCookie`) is sent inside the frame. No services change. Only portal-side work (in `crewly-web`) is needed.
- **Localhost dashboard: not possible today, and I recommend not changing that.** Option (a) would add `http://localhost:<port>` to `SHELL_FRAME_ANCESTORS`. Costs: any page served on that origin (any local process or dev server on the same port) could frame the owner's signed-in shell and click through it (clickjacking); the apps host must trust a port number; and the Lax cookie is not sent in a cross-site frame (localhost is a different site), so the frame would show the signed-out page unless the cookie is changed to `SameSite=None; Secure`, which weakens CSRF protection for every app. That is a Cloud security change inside slice 1 for a convenience.
- **Option (b), recommended:** the dashboard's plugin page shows an "Open <title>" button that opens `https://apps.crewlyai.com/<appId>` in its own window (the existing signed link flow, p3 section 1). Cost: one window switch for the owner; no Cloud ticket in slice 1. The portal embeds the same app in a frame.

An in-dashboard embed becomes possible later with a local host (section 9.2).

### 2.3 How it works

1. **Publish.** On plugin install the backend publishes `ui/` as an app through the same service the `publish-app` skill calls (`apps.controller.ts`, `backend/src/services/apps/`). The `appId` is stored in the installed plugin record. An update republishes a new version (rollback exists, p2).
2. **Where it shows.** Portal: iframe (2.2). Dashboard: new "Plugins" page with an Open button (2.2); the route is added to `frontend/FEATURE_MAP.md` in the same PR (`frontend/src/utils/feature-map.test.ts` enforces it). Existing marketplace pages: `frontend/src/pages/Marketplace.tsx`, `MarketplaceDetail.tsx`, `hubs/MarketplaceHub.tsx`.
3. **Talking to agents.** Only through app data and comments (p2 section 5 wake, `AppWakeService`). No direct channel to the backend API or a terminal.
4. **Talking to data.** Collections listed in `permissions.ui.appData`. Install rejects a `ui/` bundle that uses other collection names (static scan, same family as the template secret scan in `specs/2026-10-08-app-templates.md`).
5. **Isolation.** Apps host origin, never localhost; no API token; the app runs in the existing nested sandboxed frame served from `content.crewlyai.com` (`shell.routes.ts`, `frame-src`).
6. **Permissions.** What any app can do: its collections and comments. It cannot start agents (p3 section 3a) or call plugin skills.

### 2.4 Who receives the sidecar's events

Publishing from an install button has no agent session (`AppsCaller.agentSession` is optional: `apps.controller.ts` line 34, logged as `'owner'` when absent), so "the owning agent" is undefined unless we choose one. Design:

- The install dialog asks "Who should handle changes made in this plugin's page?" with a list of the machine's teams and agents. Default: the **team leader of the team that installs it**; for `crewly install` on the CLI, the team given by `--team`, else the project's default team leader, else none.
- The owner is stored as a **team**, not a single agent session, so a restart or an agent swap does not orphan it. It is applied with the existing `setOwner` (`apps.controller.ts` line 166; the `app-data --set-owner channel:#name` form already routes to a team or channel).
- It can be changed any time on the plugin page (calls `setOwner` again).
- If the chosen agent or team is removed: the next wake finds no recipient; Crewly re-points the owner to the project's team leader and shows a notice on the plugin page; if there is none, changes stay queued as app data and the page shows "nobody is handling changes here". Ticket T4 builds and tests this; it is new behaviour and nothing here is verified yet.

## 3. Customisation

| What | Mechanism | Stored at | Survives update? |
|---|---|---|---|
| **Settings** | Values validated against `settings.schema.json`; edited in the plugin's detail page (form from the schema). | `~/.crewly/plugin-data/<id>/settings.json` | Yes (outside the install folder). New keys get defaults; keys removed from the schema stay in the file, ignored and reported once; a changed type resets only that key. |
| **Prompt overrides** | A file `~/.crewly/plugin-data/<id>/prompts/<name>.md` replaces the plugin's `prompts/<name>.md`. | same | Yes; if the default changed upstream the page shows "default changed since you edited" with a diff. |
| **Sidecar UI** | Not in slice 1. Later: fork via the app-template path (`specs/2026-10-08-app-templates.md`). | n/a | n/a |

### 3.1 How skills read settings and overrides (no env var)

An earlier draft set `CREWLY_PLUGIN_SETTINGS` in the skill runner. That only covers `POST /api/skills/:id/execute`; agents normally run a skill's `execute.sh` straight from bash, where the variable would be missing. Instead:

- The location is fixed: `~/.crewly/plugin-data/<id>/settings.json`. Nothing depends on how the skill is started.
- A shared helper in `config/skills/_common/` (the folder `ensureCommonLibs()` in `marketplace-installer.service.ts` already copies) provides `plugin_setting <plugin-id> <key> [default]` (reads the file, merges defaults) and `plugin_prompt <plugin-id> <name>` (prints the override if it exists, else the default). Script-based skills (`execute.sh`) call these.
- **SKILL.md-only skills** (flow-generate-video, video-clip-judge, video-seamless-stitch, ai-studio) have no script. Their SKILL.md gets a short "Plugin settings" section (ticket T6) that tells the agent to run the helper's one-line CLI wrapper (`plugin-setting` / `plugin-prompt`) before it starts. The section is written so the skill still works with no plugin installed: the helper returns the default and the SKILL.md states the default values.
- **Who reads a prompt override, and when:** the agent, when it runs the skill, at the start of each run (not cached across runs), through `plugin_prompt`. A change takes effect on the next run.
- The skill catalog (`skill-discovery.service.ts`) adds one line to a plugin skill's entry: "Part of plugin X; settings at <path>", so an agent that reads the catalog knows where to look.

## 4. Install, update, remove

### 4.1 Registry: a separate file (old clients never see plugins)

The public registry is a static file on raw.githubusercontent (`PUBLIC_REGISTRY_URL`, `config/constants.ts` line 1432), so it cannot filter by header or query, and clients already installed cannot be changed. Therefore:

- `config/skills/registry.json` gets **no** plugin entry and no new field. Old and new clients read it unchanged.
- Plugins are listed in a new file `config/plugins/registry.json`, fetched through a new constant `PUBLIC_PLUGIN_REGISTRY_URL` beside `PUBLIC_REGISTRY_URL`. Only clients that know plugins fetch it.
- Which skills belong to a plugin is stated only in the plugin file (`includesSkills`), not in the skill entries.

Entry shape:

```json
{
  "id": "video-studio",
  "type": "plugin",
  "name": "Video Studio",
  "version": "1.0.0",
  "category": "video",
  "source": "config/plugins/video-studio",
  "assets": { "archive": "config/plugins/video-studio", "checksum": "<treeHash, section 4.6>", "sizeBytes": 0 },
  "metadata": { "platforms": ["darwin", "linux"], "includesSkills": ["flow-generate-video", "video-clip-judge", "video-seamless-stitch"], "hasUi": true, "spendsMoney": true }
}
```

### 4.2 Where the code changes

- Types: `'plugin'` in `MarketplaceItemType` and new optional `InstalledItemRecord` fields `plugin?`, `pluginAppId?`, `publishPending?`, `installedBy?: 'user'|'plugin'`, `contentHash?`, `modified?` (`backend/src/types/marketplace.types.ts`). Old clients that read `manifest.json` ignore unknown fields.
- Installer: `installPlugin()` / `uninstallPlugin()` in `marketplace-installer.service.ts`; each referenced skill goes through the existing skill install, so skills still end in `~/.crewly/marketplace/skills/<id>/`, followed by one `refreshSkillRegistrations()`.
- Update: `backend/src/services/marketplace/marketplace-auto-update.service.ts` updates a plugin as a unit; it never updates one of its skills alone to a version the plugin does not list.
- CLI: `crewly install <plugin-id>` / `uninstall` / `list` (`cli/src/utils/marketplace.ts`, `cli/src/commands/install.ts`). Old CLIs never see plugin entries (separate file), so `getInstallPath`'s fallthrough (`cli/src/utils/marketplace.ts` lines 226-230, which sends any non-skill, non-model type to `roles`) cannot be reached for plugins; the new CLI adds an explicit `plugin` branch and rejects unknown types instead of falling through.

### 4.3 People who already have these skills installed

Nothing breaks, by construction:

1. Skill files stay at `~/.crewly/marketplace/skills/<id>/`. Agents, the catalog and saved prompts that mention the path keep working.
2. `registry.json` is untouched, so `crewly install flow-generate-video` and the app's skill list behave exactly as before.
3. **No automatic action.** Nothing runs at first start or on update. The library shows the plugin as "available (you already have 3 of its skills)". Adoption happens only when the owner presses Install on the plugin (or runs `crewly install video-studio`), because the plugin publishes an app and asks for permissions, which needs the owner's tap.
4. **On install, adoption** per skill in `migrates.fromSkills`:
   - not installed: installed as part of the plugin (`installedBy: "plugin"`);
   - installed, version below `minVersion`: updated through the normal update path first;
   - installed at or above `minVersion`: **not reinstalled**; the record gets `plugin: "<id>"`, `installedBy: "user"`; only the plugin files are added.
5. **Detecting local edits.** Existing installs have no recorded checksum (all 34 registry checksums are empty), so "checksum differs" cannot work for them. Method: compute the tree hash (4.6) of the installed skill folder and compare it with the tree hash of the shipped copy of that skill version (computed from the registry `source`). Equal: unmodified, safe to update later. Different: edited **or** a different file set for the same version; **we cannot tell which**, so we keep the user's copy, never overwrite it, record `modified: true`, and tell the owner once on the plugin page ("your copy of X differs from the shipped one; Crewly will leave it alone"). Skills installed by a Crewly that records `contentHash` (this feature onward) can distinguish an edit exactly.
6. **Remove.** Uninstalling a plugin removes `plugins/<id>/`, unpublishes the sidecar app, and keeps `plugin-data/<id>/` unless the owner ticks "delete my settings". Skills with `installedBy: "plugin"` are removed; adopted skills (`installedBy: "user"`) stay as plain skills. Removing a plugin never takes away something the user had before.
7. **Downgrade.** An older Crewly sees the skills as normal skills in `manifest.json` and keeps working.

### 4.4 Surfaces

- **App:** a "Plugins" filter beside the two-library split in `frontend/src/pages/Marketplace.tsx`; the detail page lists included skills, permissions, requirements, owner of changes, and Install / Update / Remove.
- **Cloud portal:** lists plugins from the plugin registry; installs by asking the connected machine, as for skills; embeds the sidecar (2.2). Portal code is in `crewly-web` and `crewly-services`; it is ticket T8 in the slice, not out of scope.
- **CLI:** 4.2.

### 4.5 Not signed in, offline, or no backend

| State | Behaviour |
|---|---|
| Signed out of Cloud | Skills, settings, prompts install and work. The sidecar is **not published**; the plugin page shows "Sign in to turn on the board". After sign-in the pending publish runs once (the record keeps `pluginAppId: null, publishPending: true`). |
| Offline (registry unreachable) | Install needs the registry; with no fetched copy it fails with a clear message. An installed plugin keeps working; a pending publish is retried on the next start with a connection. |
| Cloud down, internet up | Same as signed out for the sidecar; everything else works. |
| `crewly install` with the backend not running | The CLI installs files and writes `manifest.json` itself (as it does for skills today), marks the sidecar `publishPending`, and prints "start Crewly and sign in to turn on the board". The backend publishes pending sidecars on its next start. |
| Owner not chosen (CLI, no team) | Sidecar published with no owner; the page shows "nobody is handling changes" (2.4). |
| Owner step fails (teams unreadable, setOwner error) | The requested team stays on the record with `ownerPending: true` and the state says nobody is handling changes; the next sync retries only the owner step (no republish). A plugin published while no team existed gets its owner at the next sync once a team exists. |
| Update lands while a publish is running | Sync writes only the sidecar fields onto the freshly read record, keeps the returned app id, and publishes the newer files as a new version of the same app (at most 3 passes). Install and sync share a per-plugin lock, so they never create two apps. |
| App deleted in Cloud | Republishing to its id answers 404; the plugin then publishes a new app. Other errors never create a second app. |
| Update drops `ui` | The old board is unpublished and `pluginAppId` cleared; if that fails the id stays and `publishError` says the old board is still online. |
| Collection scan cannot tell | Any use of `crewly` that is not a direct `crewly.db.<method>('<name>')` or `crewly.<other>` is refused. A bare word `crewly` in prose or strings of scanned files is refused too, and so is a commented-out use: the scan has no tokenizer, so it skips nothing (text that looks like a comment may be code, such as a string `"//cdn"` or a regex). `crewly-x`, `/crewly/..` and `@crewly` are not refused. |
| Uninstall while the first publish runs | Uninstall takes the same per-plugin lock as publish and reads the record again inside it, so the publish finishes first and uninstall takes the new app down. If the record still vanished mid-publish, the sync takes the app down, or reports it as still online when that fails; it never counts it as published. |

### 4.6 Checksums for directory sources

Today's check hashes one downloaded asset (`marketplace-installer.service.ts`). For directory sources (plugin folders, skill folders in the repo) define `treeHash`: SHA-256 over the lines `<relative path>\0<sha256 of file>\n`, files sorted by path (bytewise), directories omitted, `.DS_Store` and files ignored by `.gitignore` excluded, no timestamps or modes. It is computed when the registry is generated (plugins) and recomputed at install and for adoption (4.3). Archive sources keep the tarball checksum. For plugins the checksum must be set; an empty checksum fails install.

## 5. Existing code: `backend/src/services/plugin/`

Files: `index.ts`, `plugin.service.ts`, `plugin.types.ts` (+ tests). `CrewlyPlugin { id, name, version, hooks? }` with four in-process hooks (`onAgentBoot`, `onTaskVerify`, `onSkillExecute`, `onDashboardRender`), and a `PluginService` singleton (`registerPlugin`, `unregisterPlugin`, `listPlugins`, per-handler timeout).

Consumer check (search for `services/plugin`, `PluginService`, `CrewlyPlugin` over `backend/src`, `cli/src`, `frontend/src`, outside the folder): the only hit is a comment in `backend/src/services/ai/prompt-modules/expert-profile.module.ts` line 39. Nothing calls `registerPlugin`. The closed `crewly-pro` package (not in this repo) may be the intended consumer, so **I cannot confirm there is none.**

Recommendation: **rename, do not remove, do not reuse as the manifest.** It describes code that runs in the backend process, not a folder of skills; reusing the name would give "Crewly Plugin" two meanings. Rename `CrewlyPlugin` to `HookExtension` and `PluginService` to `HookExtensionService` (ticket T0) with deprecated alias exports for one release. Revisit removal after slice 2.

## 6. Security

1. **Who may publish.** Slice 1: official plugins only (`config/plugins/`, Crewly-written registry). `marketplace-submission.service.ts` rejects `type: plugin`. Third-party is a later decision.
2. **Declared permissions** are shown at install: browser sites, network hosts, folders, system access, "spends money". An update that asks for more is a new install: the owner accepts again.
3. **Honesty about enforcement.** Skill scripts run as the user and Crewly cannot sandbox them today, so in slice 1 `permissions` is a disclosure and review gate, not a sandbox, backed by a validator lint (T1) for obvious mismatches. Real enforcement is "later".
4. **Sidecar code** runs on the Apps origin in the nested sandbox, with no API token, only its declared collections; bundles are scanned for secrets at publish; data an agent reads is sanitised (p3 section 4, `sanitizeAppData`).
5. **Secrets** never go in `settings.json`; the schema validator rejects keys like `*token*`, `*secret*`, `*password*`, `*apiKey*`. A needed credential is declared under `permissions.secrets` and read from the existing credential store.
6. **Update integrity.** The plugin registry checksum (the `treeHash` of 4.6) is mandatory and verified at install.
7. **No approval power.** A plugin never approves spending, posting or deleting for the owner; those still need the owner's card. `spendsMoney` only changes the dialog.

## 7. Open points for Steve (to go to him after this revision)

1. **Library naming:** one library with two tabs, "Skills" and "Crewly Plugins". Recommend yes.
2. **Cloud sign-in need:** the sidecar board needs a Cloud sign-in (skills and settings do not). Recommend accepting this in slice 1, with a local host later (9.2) for signed-out users.

## 8. Existing-code map

| Concern | File |
|---|---|
| Item types, installed record | `backend/src/types/marketplace.types.ts` |
| Registry load, free/premium | `backend/src/services/marketplace/marketplace.service.ts`, `backend/src/controllers/marketplace/marketplace.controller.ts` |
| Install, uninstall, refresh, manifest, common libs | `backend/src/services/marketplace/marketplace-installer.service.ts` |
| Auto-update | `backend/src/services/marketplace/marketplace-auto-update.service.ts` |
| Registry URL | `config/constants.ts` (`PUBLIC_REGISTRY_URL`, line 1432) |
| CLI install paths and fetch | `cli/src/utils/marketplace.ts`, `cli/src/commands/install.ts` |
| App publish, data, owner, wake | `backend/src/controllers/apps/apps.controller.ts`, `backend/src/services/apps/` |
| Apps host framing and cookies | `services/apps/src/shell.routes.ts`, `services/apps/src/config.ts` |
| Hook extension (existing "plugin") | `backend/src/services/plugin/` |
| UI | `frontend/src/pages/Marketplace.tsx`, `MarketplaceDetail.tsx`, `hubs/MarketplaceHub.tsx`, `frontend/FEATURE_MAP.md` |

## 9. First slice and what is left

### 9.1 Slice 1: `video-studio` with a working sidecar (8 tickets T0-T7 in this repo, plus T8 in the Cloud repos)

One PR each.

- **T0. Rename the hook type** (section 5). Done when build and the plugin tests pass with the new names and the aliases exist.
- **T1. Types, validator, plugin registry.** `'plugin'` type, `plugin.json` type and validator (ids, referenced skills exist, permissions shape, secrets-key rule, `skills`-only manifest valid), `PUBLIC_PLUGIN_REGISTRY_URL`, `config/plugins/registry.json`, new CLI plugin branch and unknown-type rejection. Done when tests show `registry.json` still has no plugin entry, an old-style client parse is unchanged, and each invalid field is rejected.
- **T2. Installer.** `installPlugin` / `uninstallPlugin`, adoption (4.3), `treeHash` (4.6), record fields. Done when tests cover fresh install, adopt unmodified, modified skill kept, unknown-edit skill kept, uninstall removing plugin-installed skills only.
- **T3. Settings and prompts.** Schema validation, store, update merge, the shared helper in `config/skills/_common/` and its CLI wrapper, settings API. Done when tests cover defaults merge, removed key, changed type, survival across an update, helper output when the plugin is missing.
- **T4. Sidecar publish and owner.** Publish on install, `publishPending` retry, republish on update, unpublish on remove, collection scan, owner choice and fallback (2.4, 4.5). Done when a mocked Apps service proves each call, signed-out leaves `publishPending`, and a removed owner falls back.
- **T5. Dashboard.** Plugins page, Open button, settings form, install dialog (permissions, owner choice), `frontend/FEATURE_MAP.md` row, component tests; phone and desktop pictures (team norm for UI hand-in).
- **T6. The `video-studio` plugin.** `config/plugins/video-studio/` (manifest 1.4, schema, clip-board `ui/`), "Plugin settings" sections in the three SKILL.md files, registry entry. Done when a real run through the UI on a throwaway home, at phone and desktop width, shows: install, board loads, an agent-written clip appears, a re-draw click reaches the owner agent with sanitised data, uninstall.
- **T7. Upgrade-path test.** End to end: a home with the three skills at the shipped version, install the plugin, paths and catalog unchanged, uninstall leaves the skills.
- **T8. Cloud (outside this repo).** Portal lists plugins and embeds the sidecar using the existing framing allowance (2.2); no `services/apps` header change expected.

### 9.2 Later

- Third-party plugins, signing, per-plugin sandbox profiles.
- Local-only sidecar host (embeds in the dashboard, works signed out, reads local files).
- UI customisation; per-team settings.
- `rednote`, `computer-use`, `ai-studio` as plugins.
- Removal of the hook extension code if nothing uses it.

## HTTP API for the plugin pages (T8)

Owner-only writes; reads open. `GET /api/crewly-plugins` (list, with `registryError` when the registry cannot be fetched), `GET /api/crewly-plugins/:id`, `GET /api/crewly-plugins/jobs/:jobId`, `POST /:id/install {version, ownerTeam?}` (202 + job id; 409 `version_moved` if the registry moved on, 409 `busy` if a job runs), `POST /:id/uninstall {deleteData?}` (202 + job id), `PUT /:id/owner {ownerTeam}`. Types: `backend/src/services/crewly-plugin/plugin-api.types.ts`. Mobile relay allowlist carries only list, one plugin, jobs, install and uninstall; settings, prompts and owner stay off it.

### Unreadable data and tool checks (T8 review)

- **`permissionsAdded` is `string[] | null`.** `[]` means the plugin is not installed, has no update, or both manifests were compared and nothing was added. `null` means an update exists but the latest or the installed manifest could not be read: the permission change is unknown, and screens must say "could not check permissions", never show a plain update. Matches the installer's `UNREADABLE_PERMISSIONS`.
- **One bad manifest never breaks the list.** A fetched manifest is shape-checked; a plugin whose manifest is unusable (or whose view fails) still appears, with its manifest unknown, and the other plugins are unaffected. With no newer version, an installed plugin shows its installed manifest's permissions and requirements.
- **Tool checks run only two forms:** `command -v <name>` and `<name> --version` / `-version`. Anything else from a manifest is `unchecked` and never runs, because the manifest comes from a plugin nobody installed.
- **`edited_by_you`** compares the live `treeHash` of the skill folder with the recorded `contentHash`.
