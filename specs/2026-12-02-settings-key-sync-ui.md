# Settings UI for key sync: screens and messages (CREW-1394 PR 3, draft for review)

Addendum to `2026-12-02-settings-key-sync.md` section 8. No code yet; this is the mock to agree on before building.
Author: Quinn. Reviewer: Sam (Ava's questions answered in section 1).

## 1. Questions first

| Question | Answer |
|---|---|
| Who sees it? | The owner, on the Settings -> API keys tab of any machine signed in to Crewly Cloud. |
| What are they trying to do? | (a) get the same provider keys on a second machine without pasting them; (b) approve a new machine safely; (c) remove a lost or stolen machine; (d) understand why a key did not arrive. |
| Where is it? | A "Key sync" card at the top of Settings -> API keys, above the key fields. No new tab, no new route (so no feature-map route row; the existing `/settings` row gets the new `data-testid` anchors). |
| What do they never see? | A key value, a private key, a certificate or a signature. Fingerprints, machine names and times only. Masked values stay masked. |
| What is the one risky step? | Approve. It needs the fingerprint typed or confirmed from the OTHER machine's screen, never a bare "OK". |
| Cloud not signed in? | The card shows "Sign in to Crewly Cloud first" with the existing Cloud login button; nothing else. |
| Language | English in the repo; the UI follows the existing i18n pattern of the Settings tabs. |

## 2. States of the card

The card renders from `GET /api/keysync/status` (`state`: `off | waiting | active | circle-changed | revoked`), polled every 10 s while the tab is open and refreshed after every action.

### 2.1 Off (default)

```
Key sync                                                     [ Off ]
Use the same provider keys (Anthropic, OpenAI, Gemini, DeepSeek) on all your machines.
Keys are encrypted on this machine before they leave it. Crewly Cloud only carries
encrypted data and cannot read your keys. Each new machine needs your approval.

What travels: the keys in this tab.     What does not: anything else in Settings,
your chats, your files.

[ Turn on key sync on this machine ]
```

### 2.2 First machine (nothing in the account yet)

After "Turn on": state `active`, this machine is the first.

```
Key sync                                                      [ On ]
This machine: Mac mini            Fingerprint  6D8S-FU66-KUAJ-F64J
You started key sync here. Turn it on on your other machines to join them.
Last sync: just now

Machines
  Mac mini   this machine · first            6D8S-FU66-KUAJ-F64J
[ Sync now ]   [ Turn off on this machine ]
```

### 2.3 Joining machine, waiting for approval (state `waiting`)

Only this is shown; no keys, no machine list.

```
Key sync                                                  [ Waiting ]
Waiting for approval from one of your other machines.
Check that this fingerprint is the one shown on that machine:

        6D8S-FU66-KUAJ-F64J        (this machine: MacBook)

On the other machine open Settings -> API keys and approve "MacBook".
[ Cancel and turn off ]
```

### 2.4 Approving a machine (on a trusted machine)

A pending machine appears at the top of the card, yellow. The expected fingerprint is NEVER shown here (otherwise the owner copies it from the same screen and the check proves nothing):

```
A machine wants to join
  MacBook  ·  first seen 2 min ago
  Type the fingerprint shown on the new machine's screen:
  [ ____-____-____-____ ]   [ Approve ]   [ Reject ]
```
- The page holds the pending machine's fingerprint only to compare (it is not rendered, not in the DOM text, not in an attribute a screen reader reads, not in the CLI output). Approve is enabled only when the typed value matches (case, spaces and dashes ignored); the server compares again and refuses a mismatch.
- A wrong value shows "That does not match. Do not approve. Reject this machine if you did not just turn on key sync on it." and sends nothing.
- Reject: one tap; confirms "MacBook rejected. It cannot ask again for 24 hours."
- Success: "MacBook approved. Your keys are on their way to it."
- Accessibility: the box is a labelled input (`<label>` "Fingerprint shown on MacBook"), Approve is a real button reachable by Tab right after the box, Enter in the box submits, the result and the mismatch warning are announced (`role="alert"` / `aria-live="polite"`), focus returns to the card heading after approve or reject, and no action depends on colour alone (yellow is paired with the words "A machine wants to join").
- In `circle-changed` there is no Approve, Reject or pending list anywhere (the card body is replaced by the red message).
- The CLI follows the same rule: `crewly keysync status` lists the waiting machine and says "approve with: crewly keysync approve <id> --fingerprint <the fingerprint shown on the new machine>"; it does not print the value.

### 2.5 Active, several machines

```
Key sync                                                      [ On ]
This machine: Mac mini   6D8S-FU66-KUAJ-F64J      Last sync: 2 min ago
Last change: gemini key, from MacBook, 14:02

Machines
  Mac mini   this machine · first                        6D8S-...
  MacBook    trusted · seen 2 min ago                    JJJJ-...    [ Remove ]
  iMac       removed                                      EEEE-...
[ Sync now ]   [ Turn off on this machine ]
```
- "from MacBook" appears once next to a key changed by sync (the key field shows a small note "Updated from MacBook at 14:02", cleared on the next local edit).
- Local keys replaced when this machine joined: "3 keys on this machine were replaced by your account's keys when it joined. The old values are kept for 7 days. To get them back run: crewly keysync restore-replaced" (shown while `replacedCount > 0`; values are never shown in the UI).

### 2.6 Remove (revoke) a machine

Remove opens a dialog; it is the other risky step.

```
Remove MacBook?
It will receive no new keys and cannot read future changes.
It still holds the keys it already received. Remove it only after you also:

  [ ] Rotate the Anthropic key at the provider
  [ ] Rotate the OpenAI key at the provider
  [ ] Rotate the Gemini key at the provider
  [ ] Rotate the DeepSeek key at the provider
      (only the providers that have a key are listed)

[ Cancel ]   [ Remove MacBook ]
```
The checklist is a reminder, not a gate: Remove is enabled without ticking. After removal: "MacBook removed. Rotate the keys listed above; the new values will sync to your other machines."
- The first machine can be removed only from itself (shown as "Turn off on this machine"); other machines show no Remove for it.

### 2.7 Turn off on this machine

Dialog: "Stop syncing on this machine? Your local keys stay as they are. Other machines keep syncing without this one." [ Cancel ] [ Turn off ]. Calls `leave` (this machine revokes itself).

## 3. Messages (exact copy)

| Situation | Where | Text |
|---|---|---|
| Updates missing (`updatesMissing`) | yellow line in the card | "Some updates did not arrive. This machine asked your other machines for a fresh copy; it usually fixes itself within a minute." |
| Approved by a removed machine | orange box in the card (not the approve box) | "iMac was approved by a machine that was removed, so this machine does not trust it yet. If you recognise it: remove it here, then turn key sync on again on iMac and approve it with its fingerprint. If you do not, remove it." [ Remove iMac ]. Why not "approve again": Cloud accepts a certificate only for a machine it lists as waiting (409 not_pending otherwise), so the way back is remove, then join again. Status field `approvedByRemoved` lists machines Cloud calls trusted that this machine's own check does not. |
| Another machine already started key sync (we asked to be first and Cloud said an account circle exists but no machine is trusted) | card, state `waiting` variant | "Another machine already started key sync. Finish it there, or reset key sync for this account." [ How to reset ] (explains `crewly keysync leave` on every machine and then turning on again) |
| Circle changed (`circle-changed`) | red, replaces the card body | "This account's key sync group changed in a way this machine does not trust. Sync is stopped and nothing was sent or applied. If you did not expect this, turn off key sync on every machine and check Cloud sign-in." [ Turn off ] |
| This machine was removed (`revoked`) | card | "This machine was removed from key sync. Your local keys were not touched. Turn on again to ask to join." |
| Not signed in to Cloud | card | "Sign in to Crewly Cloud first." [ Sign in ] |
| Last error (`lastError`) | small gray line | Plain words: `send: 502` -> "Could not reach Crewly Cloud, will retry"; `409 key_mismatch` -> "This machine's key sync identity changed. Turn off and on again."; anything else -> "Key sync hit an error. Details are in the Crewly log." No raw codes. |
| Rate limit | gray line | "Crewly Cloud asked us to slow down; retrying." |

## 3b. CLI `crewly keysync restore-replaced` (in the build PR)

Lists what a join replaced, provider names and dates only, never values:

```
Replaced when this machine joined (kept until 2026-12-09):
  1. openai    global                    replaced 2026-12-02 14:05
  2. gemini    runtime override codex    replaced 2026-12-02 14:05
Restore which? (numbers, "all", or empty to cancel):
```
Restoring writes the old value back as a normal local edit, so it syncs to the other machines like any change (the confirm line says so: "This will also replace the value on your other machines."). Asks for confirmation (`--yes` skips it for scripts); an expired or already restored entry is not listed; `--list` only prints. Backend: `GET /api/keysync/replaced` (names and dates) and `POST /api/keysync/restore-replaced` `{ids}`; the value is read from the 0600 replaced file on this machine only.

## 4. What the status API needs (small additions to part 3)

Everything above reads from the existing status except:
1. `approvedByRemoved: string[]` (machine ids whose approver is revoked): computed from the trust result.
2. `circleHint: 'none' | 'started-elsewhere'` for the "another machine already started" message: set when the genesis registration got 409 `genesis_exists` and no machine of the account is trusted.
3. `replacedCount` and `lastUpdatedFrom` already exist; `lastError` is mapped to plain words in the UI (table above), raw codes stay in the API.

No new endpoints. Backend change is one status function plus tests.

## 5. Build plan (after this mock is agreed)

- `frontend/src/components/Settings/KeySyncCard.tsx` + `.test.tsx` (one file, one test file), mounted in `ApiKeysTab.tsx`; small API helper beside it.
- `data-testid`s: `keysync-card`, `keysync-state`, `keysync-fingerprint`, `keysync-turn-on`, `keysync-machine-<id>`, `keysync-approve-input`, `keysync-approve`, `keysync-reject`, `keysync-remove-<id>`, `keysync-revoke-checklist`, `keysync-leave`, `keysync-error`, `keysync-missing`; listed in `frontend/FEATURE_MAP.md` on the `/settings` row.
- Tests: each state renders from a status fixture; approve disabled until the fingerprint matches; wrong fingerprint shows the warning and sends nothing; remove dialog lists only providers that have a key; no key value anywhere in the DOM (negative control: a fixture containing a placeholder value must not render it); error mapping table.
- Browser check on a throwaway backend with a stand-in claude (two local backends against the fake Cloud is not possible in the UI, so the UI run uses status fixtures served by a stub): screenshots of each state attached to the PR.
- Size estimate: about 600 lines including tests, one PR.

## 6. Decisions

Decided by Sam: typed fingerprint without showing the expected value; not signed in shows the sign-in prompt only; restore of replaced keys is a CLI command in the build PR (section 3b).
