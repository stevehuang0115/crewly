---
name: nano-banana-image
title: Nano Banana Image Generation
description: "Generate images using Google's Gemini Nano Banana API. Supports standard (flash) and pro models. Use --pro flag for higher quality output with gemini-3-pro-image."
version: 1.1.2
category: design
skillType: claude-skill
assignableRoles:
  - designer
triggers:
  - generate image
  - create image
  - nano banana
  - gemini image
  - ai image
tags:
  - image
  - generation
  - ai
  - gemini
  - api
  - pro
execution:
  type: script
  script:
    file: generate.sh
    interpreter: bash
    timeoutMs: 120000
environment:
notices:
  - type: requirement
    message: This skill requires a Gemini API key. Add your API key in the skill settings.
---

# Nano Banana Image Generation

This skill enables AI image generation through Google's Gemini API.

## Overview

The Nano Banana Image Generation skill allows agents to create images from text descriptions using Google's Gemini model. This is useful for:

- Creating concept art and visualizations
- Generating placeholder images for designs
- Producing custom graphics based on descriptions
- Rapid prototyping of visual content

## Usage

To generate an image, provide a detailed text description of what you want to create.

### Example Prompts

- "A futuristic cityscape at sunset with flying cars"
- "A cozy coffee shop interior with warm lighting"
- "An abstract representation of music and sound waves"

## API Configuration

This skill requires a Gemini API key to function. The script reads the key from the `GEMINI_API_KEY` environment variable (it does not read a `.env` file):

```
export GEMINI_API_KEY=your_api_key_here
```

Models: standard is `gemini-3.1-flash-image`; `--pro` is `gemini-3-pro-image`.

### Getting an API Key

1. Visit [Google AI Studio](https://aistudio.google.com/apikey)
2. Sign in with your Google account
3. Create a new API key
4. Copy the key and add it to the skill configuration

## Best Practices

- Be specific and detailed in your image descriptions
- Include style preferences (realistic, artistic, minimalist, etc.)
- Specify desired colors, lighting, and mood
- Mention any specific elements that must be included

## Limitations

- Image generation may take 30-60 seconds
- Some content types may be restricted by the API
- Results may vary based on prompt complexity

## Use without Crewly

This skill is a self-contained folder. It works in Claude Code, Codex or a plain shell; Crewly is optional.

- **Install:** copy this folder to `~/.claude/skills/nano-banana-image/` (Claude Code; or `.claude/skills/` in a project) and/or `~/.agents/skills/nano-banana-image/` (Codex; or `.agents/skills/` in a repo). Full steps: https://github.com/stevehuang0115/crewly/blob/main/config/skills/agent/STANDALONE-SKILLS.md.
- **Requirements:** Needs `bash`, `curl`, `jq` and the `GEMINI_API_KEY` environment variable (get one at https://aistudio.google.com/apikey; it is read from the environment, not a `.env` file). Run `bash <skill-folder>/generate.sh "a red bicycle" --out bike.png` (add `--pro` for the higher-quality model).
- **Inside Crewly** nothing changes. The script reads `GEMINI_API_KEY` from the environment in both cases; it does not look in Crewly settings.
