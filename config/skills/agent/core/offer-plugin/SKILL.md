---
name: Offer Plugin
description: "Put a Crewly plugin you made (skills, settings, its own screen) into the owner's Toolbox so they can install it. For the owner's own plugins: nothing is made public."
version: 1.0.0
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
