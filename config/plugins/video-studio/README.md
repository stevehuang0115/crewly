# Video Studio

Makes short films with Flow and keeps the work in one place.

It adds to three video skills you may already have (`flow-generate-video`, `video-clip-judge`, `video-seamless-stitch`):

- **Clip board:** a page that lists each clip of a film, the review result and the credits it used. You can ask for a redo or leave a comment on a clip. Requests go to the agent that handles changes for this project.
- **Settings:** the Flow account, the model, the clip length, the credit budget per film and the number of redraws per clip. Your edits are kept when the plugin updates.
- **Prompts:** the clip prompt, the judge checklist and the stitch check. Edit them in the plugin settings; your edits are kept when the plugin updates.

The three skills still work without this plugin. They use their built-in defaults.

## Clip board data

The board reads two app collections that the agent writes (the exact fields are listed in the plugin section of the `flow-generate-video` skill): `films` (`name`, `creditBudget`, `creditsUsed`, plus a reserved doc `handler`) and `clips` (`filmId`, `index`, `title`, `seconds`, `credits`, `verdict`, `note`, `draw`, `maxDraws`, `redoRequested`, optional `fileId`, `videoUrl`).

Needs the `remote-browser` skill, `ffmpeg` and `python3`. Tested on macOS only.
