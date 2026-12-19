#!/bin/bash
# Nano Banana Image Generation Script
# Calls the Gemini API to generate an image. Self-contained: needs only bash,
# curl and jq, and the GEMINI_API_KEY environment variable (no Crewly).
#
# Usage: generate.sh "<prompt>" [--pro] [--out FILE]
#   --pro       Use gemini-3-pro-image (higher quality)
#   --out FILE  Also decode the first returned image and save it to FILE
#   default     Print the raw API JSON response on stdout

set -eu

for tool in curl jq; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "Error: required tool not found: $tool (install it, e.g. brew install $tool or apt install $tool)" >&2
        exit 1
    fi
done

# Check for required environment variable
if [ -z "${GEMINI_API_KEY:-}" ]; then
    echo "Error: GEMINI_API_KEY environment variable is not set (get a key at https://aistudio.google.com/apikey and run: export GEMINI_API_KEY=...)" >&2
    exit 1
fi

MODEL="gemini-3.1-flash-image"
PROMPT=""
OUT_FILE=""

while [ $# -gt 0 ]; do
    case "$1" in
        --pro) MODEL="gemini-3-pro-image" ;;
        --out)
            shift
            if [ $# -eq 0 ]; then echo "Error: --out needs a file path" >&2; exit 1; fi
            OUT_FILE="$1"
            ;;
        *) [ -z "$PROMPT" ] && PROMPT="$1" ;;
    esac
    shift
done

if [ -z "$PROMPT" ] && [ ! -t 0 ]; then
    read -r PROMPT || true
fi

if [ -z "$PROMPT" ]; then
    echo "Error: No prompt provided" >&2
    exit 1
fi

# Fail before the paid API call if the output file cannot be written
if [ -n "$OUT_FILE" ]; then
    OUT_DIR=$(dirname "$OUT_FILE")
    if [ ! -d "$OUT_DIR" ]; then
        echo "Error: --out folder does not exist: $OUT_DIR (create it first, e.g. mkdir -p \"$OUT_DIR\")" >&2
        exit 1
    fi
    if [ ! -w "$OUT_DIR" ]; then
        echo "Error: --out folder is not writable: $OUT_DIR" >&2
        exit 1
    fi
fi

API_URL="https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent"

# Build the payload with jq so quotes and newlines in the prompt are escaped
PAYLOAD=$(jq -n --arg text "Generate an image: $PROMPT" \
    '{contents:[{parts:[{text:$text}]}],generationConfig:{responseModalities:["Text","Image"]}}')

RESPONSE=$(curl -s -X POST "$API_URL" \
    -H "x-goog-api-key: ${GEMINI_API_KEY}" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD")

if [ -z "$RESPONSE" ]; then
    echo "Error: empty response from the Gemini API (network problem?)" >&2
    exit 1
fi

# Check for errors
if echo "$RESPONSE" | jq -e 'has("error")' >/dev/null 2>&1; then
    echo "API Error:"
    echo "$RESPONSE" | jq -r '.error.message // .error'
    exit 1
fi

if [ -n "$OUT_FILE" ]; then
    DATA=$(echo "$RESPONSE" | jq -r '[.candidates[0].content.parts[]? | (.inlineData // .inline_data)? | select(. != null) | .data][0] // empty')
    if [ -z "$DATA" ]; then
        echo "Error: the response contains no image data (the prompt may have been blocked)" >&2
        exit 1
    fi
    echo "$DATA" | base64 --decode > "$OUT_FILE" 2>/dev/null || echo "$DATA" | base64 -D > "$OUT_FILE"
    echo "Saved image to $OUT_FILE" >&2
fi

# Output the response
echo "$RESPONSE"
