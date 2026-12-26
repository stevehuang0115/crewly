---
name: Offer Plugin
description: "Put a Crewly plugin you made (skills, settings, its own screen) into the owner's Toolbox so they can install it. For the owner's own plugins: nothing is made public."
version: 1.2.0
category: development
skillType: claude-skill
assignableRoles:
  - "*"
triggers:
  - make a plugin
  - create a crewly plugin
  - offer plugin
  - 做一个插件
  - 做个 plugin
tags:
  - plugin
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 30000
---

# Offer Plugin

When the owner asks for a plugin, build it in your project and run this. It is checked, copied to `~/.crewly/own-plugins/<id>/` and listed in the owner's Toolbox under Plugins, marked as made by their own team. **The owner installs it**; you cannot, so tell them where to find it.

**Updates.** When your team made the plugin, handles its screen, and the owner already installed it, offering a new version puts it to use at once **if it asks for nothing more** than the installed one: no new skill, role, site, host, path, secret or system access, no spending. New data collections for your own screen (`permissions.ui.appData`) are fine. The answer says which happened (`update: "updated"` or `"needs_owner"`). When it went in by itself, tell the owner what changed; when it needs the owner, tell them to update it in the Toolbox and say what new thing it asks for.

## Plugin or app?

They are different things. Make the one the owner named; when they named neither, choose with this:

| | Crewly Plugin | Crewly App |
|---|---|---|
| What it is | A part of the owner's Crewly: a piece of work the owner and the team do **together**, again and again | A thing that stands on its own, with its own address |
| Where it lives | Inside the Crewly IDE (Toolbox, then the left menu) | `apps.crewlyai.com/<id>`, opened by link |
| Who uses it | The owner, with the team answering | The owner, and anyone they share it with (it can be public) |
| What comes with it | Skills, settings and a screen, installed as one | Pages and data only |
| How it gets there | You offer it, **the owner installs it** | You publish it (`publish-app`) |
| Examples | An order board to approve work, triaging mail, following up a CRM, answering support tickets | A landing page, a form for customers, a calculator, a game, a report to send around |

One question settles most cases: **does the owner come back to it to move work forward with the team?** Then it is a plugin. If it is something to look at, hand to other people or use away from Crewly, it is an app. Never answer a request for a plugin with an app link.

## The screen: start from the kit

A plugin's screen should read as part of the IDE. Crewly ships a kit for that, and two starters that already work. Pick the nearer one:

| Starter | For | The loop |
|---|---|---|
| `starter/` (work queue) | Work that moves through steps and sometimes needs a yes or a choice: orders, content, releases | You list the work; the owner presses a choice on what waits for them |
| `starter-inbox/` (shared inbox) | Things that come in and need an answer: mail, support tickets, leads | You read it and write a draft; the owner edits and sends, or asks for another |

A CRM or any list of records is the inbox shape with a table and editable fields (`table`, `detail.fields` with `onChange`).

```bash
# from this skill's folder
cp -R ../../../../plugin-kit/starter /path/to/your/project/plugins/my-plugin
```

The kit is `config/plugin-kit/` in the Crewly package: `crewly-kit.css`, `crewly-kit.js`, `starter/`. Change `id`, `name` and the texts in the copy.

- Link the kit in your page as `crewly-kit/crewly-kit.css` and `crewly-kit/crewly-kit.js`. **Do not copy the two files**: Crewly puts them beside your screen when the owner installs, so every plugin gets the current look.
- `CrewlyKit.draw(root, view)` draws the common parts from plain data: numbers that filter, tabs, cards with buttons for what waits for the owner, rows with a step and a progress bar, tables, an empty state, and one thing open beside the list (its fields, the conversation so far, a reply box with your draft in it). The top of `crewly-kit.js` lists every field. Draw again whenever the data changes: what the owner has typed is kept.
- Nothing leaves on the owner's behalf from the screen itself. The screen writes the owner's decision to app data; **you** act on it (send the mail, update the CRM) and write back what happened.
- The starter is a **work queue**: one document per piece of work in the collection `items`, `state` = `waiting` / `doing` / `done`. When the owner presses a choice the screen writes `answer` on the document and you are told (`[APP CHANGES]`). Read it, act, and move the item on. That is the loop a plugin is for: do not make a screen the owner can only look at.
- What the IDE already shows, leave out: the plugin's name, its version, a back button, full screen. Start with the work.
- Inside the IDE Crewly's own bar is not drawn at all: the IDE's page is the frame. Nothing to call.
- Say what waits for the owner in a sentence they can answer ("Review scored 76, under the 80 line. Ship this cut, or one more round?"), and give the answer as buttons.
- Write who did what and when on each item, and keep an honest empty state (who fills this, and when it was last filled).
- Phone: the kit stacks and enlarges buttons below 640 px. Check your own additions at 390 px wide.
- The kit follows the IDE by itself: light or dark as the owner has it, the IDE's own colours, the IDE's surface as the ground, and the IDE's page does the scrolling (a screen with one thing open beside the list keeps the pane and scrolls its halves). **Never set a page background or fixed colours of your own on top of the kit**: a dark screen in a light IDE reads as a foreign page. Use the `--ck-*` variables for anything you add.
- Without the kit you can still follow the IDE: `crewly.shell.onHost(fn)` hands you `{ theme: 'light' | 'dark', tokens }` when the screen is shown inside the IDE, and `crewly.shell.setHeight(px)` lets the IDE's page scroll your screen (`null` keeps the pane). A screen that does neither is shown as it is, in the pane.
- Your own look is allowed: override the `--ck-*` colours, add your own styles, or leave the kit out and the screen is all yours. Keep text readable in light and in dark either way.

Fill the data **before** you tell the owner it is ready, and keep it fresh on a schedule, not by hand.

## The folder

```
my-plugin/
  plugin.json          required
  ui/index.html        its own screen (optional)
  skills/<id>/         skills that come with it (optional)
```

A complete example ships with Crewly: `config/plugins/video-studio/` in the Crewly package (from this skill's folder: `../../../../plugins/video-studio/`). Copy its `plugin.json` and change it. For a plugin with only a screen, `skills` is `[]`. List a skill of your own with `"bundled": true`.

A screen reads and writes app data like a Crewly app. Name every collection it uses in `permissions.ui.appData`. Ask only for the permissions it needs: the owner sees them before installing.

## Update

Raise `version` in `plugin.json` and run this again. The owner is offered the update; it is not installed by itself.

## Example

```bash
bash execute.sh --dir ./plugins/flopost-orders
```

If something is wrong with the plugin, the answer says what. Put it right and run it again.
