# Checking Cloud's signature on relayed messages

Companion of crewly-services `auth/specs/2026-12-04-signed-relay-messages.md` (wire format).

Checked: `slack_event`, and `api_request` / `chat_request` that carry `signed`. A signed message is
accepted only with a pinned key, this account, this machine's queue, the same type, an allowed origin,
an age within 24 h (events) or 5 min (requests), and an event id not seen before (kept on disk).
Origin `instance` is accepted only for hand-off and room-join envelopes. Requests need origin `owner`.

`RELAY_SIGNATURE_CONSTANTS.ENFORCE` is off: results are logged, messages pass unchanged. Turn it on
only after the Cloud signs in production and its public key is in `PUBLIC_KEYS`. Rotation: ship the new
key one release before Cloud uses it. Unsigned requests keep passing until the phone app can have
Cloud sign for it.
