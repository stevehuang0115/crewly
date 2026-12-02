# Settings API key sync across machines (end-to-end encrypted)

Status: DRAFT for review (phase 1: spec and threat model, no code). Ticket CREW-1393. Date: 2026-12-02.

Owner decisions (Steve, 2026-12-02): (1) keys may travel through Crewly Cloud if it cannot read them; (2) sync ALL Settings API keys, not only ticked ones; (3) build now.

No secret value appears in this spec. Every key shown in an example is the placeholder `<value>`.

## 1. Goal and non-goals

Goal: a Settings API key entered, changed or removed on one machine of an account shows up on the account's other machines, with Crewly Cloud only ever holding ciphertext it cannot open.

In scope (what syncs): the `apiKeys` section of `~/.crewly/settings.json` and nothing else:
- `apiKeys.global.<provider>` (gemini, anthropic, openai, deepseek)
- `apiKeys.runtimeOverrides.<runtime>.<provider>` (an `ApiKeyConfig`: key and source)
- `apiKeys.skillOverrides.<skill>.<provider>` (same shape)

Out of scope, never synced: runtime sign-in tokens (Claude/Codex logins), `~/.crewly/secrets`, `~/.crewly/credentials/` (the credential store and its `master.key`), Cloud tokens (`cloud/config.json`), docker logins, OAuth grants, any other Settings section. A machine with no sync keeps working exactly as today.

## 2. How things work today (read from code, origin/main 2026-12-02)

- **Where the keys live.** `SettingsService` (`backend/src/services/settings/settings.service.ts`) keeps them in plaintext in `~/.crewly/settings.json`, written with `atomicWriteJson` and no explicit file mode (so the umask decides; the Cloud config file is written 0600 explicitly). The comment "encrypted at rest" on `ApiKeyConfig` is not true for this file. The encrypted store is a different thing: `CredentialStoreService` writes per-credential AES-256-GCM files under `~/.crewly/credentials/`, key derived with scrypt from `master.key` in the same directory (`utils/encryption.utils.ts`); it protects against a copied `.enc` file, not against someone who can read the directory. Settings keys do not go through it.
- **How the UI sees them.** `settings.controller.ts` masks keys on read (`maskApiKeysSettings`) and `restoreMaskedApiKeys` puts the stored value back when the UI sends a mask. Changed key paths are already computed there (`changedLeafPaths`) for the audit note, which tells us how to diff.
- **Scrubbing.** `SECRET_SCRUB_CONSTANTS` / `crewly security scrub-logs` mask settings keys by exact value in shell history and logs; the credential guard hook stops agents from reading them.
- **How a machine signs in to Cloud.** Device-code pairing (`cloud-device-pairing.client.ts`, crewly-auth `/api/cloud/device/*`) hands the machine an access token, a refresh token and a relay token, stored in `~/.crewly/cloud/config.json` (0600). The machine's identity is `deviceId` (UUID v4) plus `deviceName` in `~/.crewly/device.json` (`DeviceIdentityService`); the refreshed access JWT carries `deviceId`; crewly-auth's `POST /api/devices/heartbeat` takes it from the `X-Device-Id` header.
- **What Cloud knows per device today.** crewly-auth's `DeviceHeartbeatService` keeps devices in an in-process `Map` with a TTL (no persistence); relay keeps its own device list (`/api/v1/relay/devices`). There is no durable per-device record and no per-device public key. crewly-auth already has MongoDB (`mongodb.service.ts`), so the new durable state goes there.

Consequence: the `deviceId` is an identifier, not a credential (a cloned `device.json` clones it). Trust has to come from key pairs, not from the id.

## 3. Design overview

```
Machine A (in use)             Crewly Cloud (crewly-auth)          Machine B (new)
  keys: sign + box               stores public keys, certs,          keys: sign + box
                                 sealed envelopes only
  "enable sync" (genesis)  ----> machine A record
                                                               <---- register B (public keys, pending)
  shows B + fingerprint                                              shows same fingerprint
  owner compares, Approve
  signs B's certificate    ----> B approved (cert stored)
  seals all keys to B      ----> envelope for B             ----> B pulls, verifies, opens, applies
  later: change/delete key ----> one envelope per machine   ----> each machine applies
```

Properties we want and where they come from:
- Cloud cannot read values: only ciphertext sealed to machine public keys leaves a machine.
- Cloud cannot add a machine to the circle: a machine is trusted only through a certificate signed by an already trusted machine (a chain rooted at the first machine). Approval is a machine signature, not a Cloud login.
- A stolen Cloud account gets nothing: it can register a pending machine, which receives nothing until a trusted machine approves it after the owner compares fingerprints.

### 3.1 Cryptography (Node `crypto` only, no new dependency)

Each machine holds two key pairs, generated on the machine, never exported:
- a signing pair, Ed25519 (`crypto.generateKeyPairSync('ed25519')`), for envelopes, certificates and revocations;
- a box pair, X25519 (`generateKeyPairSync('x25519')`), for receiving sealed values.

Sealed box (one per envelope, ECIES-style): the sender makes an ephemeral X25519 pair, computes `crypto.diffieHellman` with the recipient's box public key, derives a 32-byte key with `crypto.hkdfSync('sha256', shared, salt = ephemeralPub || recipientPub, info = 'crewly-keysync-v1', 32)`, and encrypts with AES-256-GCM (12-byte random IV, 16-byte tag). The header (section 4) is the AAD, so an envelope cannot be re-addressed or re-labelled. The envelope is then signed with the sender's Ed25519 key over `canonical(header) || ciphertext || tag`. Reasons for these choices: all primitives are in Node's `crypto`, they are standard (RFC 7748, RFC 5869, RFC 8032, GCM), and the existing code already uses AES-256-GCM.

Public keys travel as base64 of the DER SPKI encoding (`publicKey.export({ type: 'spki', format: 'der' })`). Key id: `keyId = hex(SHA-256(signPubDer || boxPubDer)).slice(0, 16)` (Cloud recomputes it on registration). Fingerprint shown to the owner: the first 80 bits of `SHA-256(signPubDer || boxPubDer)` as 4 groups of 4 base32 characters from an alphabet without look-alikes (no I, O, 0, 1), for example `6D8S-FU66-KUAJ-F64J` (16 characters carry exactly 80 bits), the same on both screens. Collision-resistance of 80 bits is enough for an interactive "compare these" step; a 2^80 second-preimage attack to impersonate a machine at approval time is not practical in the minutes the pairing lives.

Private half storage: `~/.crewly/keysync/<accountId>/machine-keys.json`, directory 0700, file 0600, written with `atomicWriteFile({ mode: 0o600 })`. Same trust boundary as `cloud/config.json` and `master.key`: anyone who can read the user's home directory can read it. We do not wrap it with `master.key` (it sits next to it and adds nothing) and do not use the OS keychain (a native dependency; revisit later). Private keys are never logged, never sent, and not included in backups (the existing backup push must exclude `keysync/`; test for it).

### 3.2 Trust chain, approval, revocation

- **Genesis.** The owner presses "Turn on key sync" on one machine. It creates its key pairs and a self-signed membership record. This is explicit and per machine; nothing is enabled silently (see migration, section 9). Cloud accepts a genesis only when the account has no sync machines yet.
- **Membership certificate** (signed by an approver): `{ v, accountId, machineId, signPub, boxPub, keyId, approvedBy (machineId), approverKeyId, epoch, approvedAt }`. A machine is trusted when its certificate chain leads to a trusted, not-revoked machine and, at the root, to the genesis machine. Each machine verifies chains locally from the records Cloud gives it; Cloud only transports them. Anyone can see the chain; only a trusted machine can extend it.
- **New machine.** B signs in to Cloud the usual way, then registers `{ machineId, deviceName, signPub, boxPub, selfSignature }` as `pending`. Cloud may list it to the account's machines. A machine that is `pending` is sent nothing, ever. B shows "Waiting for approval on one of your machines" and its fingerprint.
- **Approve.** On a trusted machine A, Settings lists pending machines with name and fingerprint. The owner compares the fingerprint with B's screen and presses Approve. A signs B's certificate, uploads it, then seals a full snapshot of all sync slots to B (section 5). If the fingerprints differ the owner presses Reject; Cloud drops the pending record, and the rejected `machineId` is blocked for 24 hours.
- **Revoke.** Any trusted machine can revoke any other (including a lost one) from Settings: it signs `{ revoke, machineId, epoch+1 }` and uploads it. Every machine, on its next pull, marks the machine revoked, stops sealing to it and discards its public keys. A revoked machine's later registrations or envelopes are rejected locally by the others (its signature is no longer from a trusted key). - **Revocation rules (deterministic, evaluated locally on the same records, so every machine reaches the same answer).** A stolen but still-trusted machine could try to revoke the owner's real machines and approve helpers of its own; these rules bound that:
  1. **Order of evaluation (Quinn, #1685: `orderNewRecords` in `keysync-trust.ts`).** Each machine evaluates its own append-only record of the certificates and revocations it has accepted, in the order it first saw them; it never uses the order Cloud lists, because Cloud is untrusted and can reorder or show different orders. Records new to a machine are appended in this order: (1) a record follows the certificate of the machine that signed it; (2) a record signed by a machine that is revoked by another record in the same batch (or is already revoked on this machine) follows that revocation and is therefore void, whatever its signed time or Cloud position, because the signed time is chosen by the signer and Cloud may lie; a certificate that machine really signed earlier but this machine never saw is void too, and the owner approves the machine again (the app says: approved by a removed machine, approve again); a machine revoking itself does not trigger this; (3) records left free by (1) and (2) are ordered by signed time, then certificates before revocations, then signature; Cloud `logSeq` may order them only on a machine that already holds records, never to move a record it holds; (4) machines that revoke each other deadlock rules (1) and (2): the deadlock is broken with a revocation, never a certificate, and the earlier-approved machine then stands (ties: lower `keyId`); the first machine is revocable only by itself. Every certificate and revocation also carries the signer's membership `epoch` and `keyId`. A signature by a machine that is itself revoked is void, and so is any approval or revocation it signs after its own revocation. A certificate a machine had already accepted before it saw the signer's revocation stays valid (the revoked machine is removed, its earlier helpers are not); the owner revokes such a helper too if it should go (the app lists it as approved by a removed machine). Loss of trust is transitive only for helpers a machine has not yet accepted: if X is revoked in a batch, X's unseen helper H is void and so is anything H signs.
  2. Mutual revocation (A revokes B and B revokes A): the earlier-approved machine wins (approval time in the certificate chain, the genesis machine being earliest); ties break by the lower `keyId`. The loser's revocation is void and the loser is revoked.
  3. Nobody can revoke the genesis machine except itself; to replace a lost genesis, the owner turns sync off everywhere and starts a new circle (a new genesis, pinned again). This keeps one hostile machine from taking over the root. The cost: a lost genesis machine cannot be revoked by the others and stays trusted until the owner resets the circle. The UI says so and offers "Reset the circle" (it also tells the owner to rotate provider keys).
  4. The revoker sends the revocation not only to Cloud but also to every trusted machine inside a signed envelope (type `revoke`), so a withholding Cloud cannot hide it from machines that pull envelopes (see T2/T5).
- **Self remove.** A machine can also remove itself ("Turn off sync on this machine"), which does the same with its own signature. Revocation does not un-send what that machine already holds: see threat T5.
- **Root pinning.** Cloud is untrusted, so it could show a joining machine a parallel circle with its own genesis. Every machine therefore PINS, in `keysync/<accountId>/pin.json`, the genesis `keyId` and its own approval chain (the certificates from genesis down to itself) at the moment it joins (the genesis machine pins itself). From then on a machine ignores every record, certificate, revocation or envelope that does not chain to the pinned root; a second genesis for the same account is never accepted locally, whatever Cloud says. Cloud refuses a second genesis too, but that is only a courtesy. A joining machine shows the genesis machine's name and fingerprint on the approve screen, so the owner can see which circle it is joining; a machine that finds Cloud presenting a different root than its pin shows "this account's sync circle changed: not trusted" and stops sealing and applying until the owner turns sync off and on again on purpose.
- **Roles.** All trusted machines are equal (any can approve or revoke). The UI shows who approved whom. Two machines are enough for the whole flow; one machine alone just syncs nothing.

## 4. Message format

One envelope per (change, recipient machine). JSON, `v: 1`; unknown `v` is ignored and surfaced as "update Crewly to sync" (forward compatibility).

```json
{
  "v": 1,
  "id": "<uuid of the envelope>",
  "type": "apply",
  "accountId": "<account id>",
  "from": { "machineId": "<uuid>", "keyId": "<16 hex>" },
  "to":   { "machineId": "<uuid>", "keyId": "<16 hex>" },
  "seq": 4172,
  "createdAt": "2026-12-02T06:00:00.000Z",
  "eph": "<base64 ephemeral X25519 public key>",
  "iv": "<base64 12 bytes>",
  "ct": "<base64 ciphertext, padded>",
  "tag": "<base64 16 bytes>",
  "sig": "<base64 Ed25519 signature>"
}
```

- `type`: `apply` (slot changes), `snapshot` (the full set, sent at approval or on a resync request), `revoke` (a signed revocation delivered straight to every trusted machine, section 3.2), `resync-request` (an empty-bodied request that a machine sends when it was offline longer than the retention window; any online machine answers with a `snapshot`).
- `seq`: sender's strictly increasing envelope counter per recipient, persisted before sending. The receiver keeps the highest `seq` seen per sender and drops anything lower or equal (replay and reorder protection).
- Header fields from `v` through `eph` are the AAD of the AEAD; `sig` covers header, `iv`, `ct`, `tag`.
- Plaintext (before sealing), padded with zero bytes up to the next multiple of 512 so the Cloud cannot read a key's length from the size:

```json
{
  "changes": [
    { "slot": "apiKeys.global.anthropic", "op": "set", "value": "<value>", "counter": 93, "by": "<machineId>" },
    { "slot": "apiKeys.runtimeOverrides.gemini-cli.gemini", "op": "delete", "counter": 94, "by": "<machineId>" }
  ]
}
```

A `set` of an `ApiKeyConfig` slot carries `{ "key": "<value>", "source": "custom" }` as `value`. The slot name is inside the ciphertext, so Cloud does not learn which providers a user uses.

Limits: the serialised envelope is at most 8 KB (Cloud's cap), which in practice allows about 4 KB of plaintext, so a snapshot is split across envelopes by size (`chunkChanges`); at most 200 slots per account. The sealed plaintext is capped at 16 KB as a hard ceiling.

## 5. Change, delete and conflicts

- **Detect.** A hook in `SettingsService` compares `apiKeys` before and after every save (not in the controller: provisioning and the CLI also write Settings) with the same leaf-path diff the controller uses. Each leaf that changed, appeared or disappeared becomes a `set` or `delete` op. Equal values produce nothing. Values arriving from sync are applied through the same service with a `source: 'sync'` flag so they are not re-sent (no echo loop).
- **Counters.** Each slot has a Lamport-style counter: a new local change uses `counter = max(counter of every op seen on this account) + 1`. Each machine stores per slot `{ counter, by }` next to its keys (`keysync/<accountId>/slots.json`, no values).
- **Conflict rule: last change wins by counter.** An incoming op for a slot applies only if `(counter, by)` is greater than the stored pair, comparing the counter first and the sender `machineId` as a deterministic tie-break. A losing op is dropped silently and logged by slot name only. Two machines that edit the same slot while offline from each other converge on the higher counter; the other value is lost by design (single owner, rare). The UI shows "updated from <machine name>" so it is not a surprise.
- **Delete** is a tombstone op with its own counter, kept forever in `slots.json` (a few bytes), so a stale `set` with a lower counter cannot bring a deleted key back.
- **Fan-out.** One envelope per trusted, non-revoked machine. A machine that is offline picks them up when it comes back, until Cloud's retention (30 days). After that it sends a `resync-request` on start and receives a `snapshot`.
- **Approval snapshot.** A new machine's local keys (if any) get counter 0, so account values win; each overwritten local value is kept 7 days in `keysync/<accountId>/replaced.json` (0600) so the owner can recover it, then deleted (open question 3).

## 6. What Crewly Cloud stores, and new endpoints (crewly-services, crewly-auth)

Stored in MongoDB, per account (`userId`), new collections:
- `keysync_machines`: `machineId`, `userId`, `deviceName`, `signPub`, `boxPub`, `keyId`, `state` (`pending`|`trusted`|`revoked`|`rejected`), `certificate` (signed blob), `revocation` (signed blob), timestamps, last seen.
- `keysync_envelopes`: the envelope JSON as in section 4 (ciphertext only), `toMachineId`, `createdAt`, TTL index 30 days, deleted on ack.

Never stored: private keys, plaintext values, slot names, the account's key list. What Cloud can still learn: which machines exist, when envelopes are sent (so, roughly when a key changes), and the padded size. These are accepted metadata exposures (T3).

Endpoints, all behind the existing JWT middleware and bound to the token's `deviceId`; a request whose `machineId` differs from the token's `deviceId` is refused:

| Method and path | Purpose |
| --- | --- |
| `PUT /api/cloud/keysync/machines/:machineId` | Register or refresh own public keys. Body: `{ deviceName, signPub, boxPub, keyId, selfSig, genesis? }`; `selfSig` = Ed25519 over the UTF-8 text `crewly-keysync-register-v1\|<machineId>\|<keyId>\|<deviceName>`, checked by Cloud (proof of possession). First machine of an account with `genesis: true` is stored `trusted`; otherwise `pending`. A different key for an existing `machineId` is accepted only while it is `pending`; for `trusted`/`revoked` it is a 409 `key_mismatch` (a cloned `device.json` registers under a new id). A `rejected` id is refused until its 24 h block ends. |
| `GET /api/cloud/keysync/machines` | The account's machine records with certificates and revocations (public data only). |
| `POST /api/cloud/keysync/machines/:machineId/certificate` | A trusted machine uploads the certificate for a pending machine. The first (genesis) machine, trusted on registration, uploads its own self-signed certificate here once (`approvedBy` = itself; a second upload is 409 `already_certified`), so the record log has a root. Cloud checks it parses and that the approver is `trusted`; the real check is on each machine. |
| `POST /api/cloud/keysync/machines/:machineId/reject` | A trusted machine rejects a pending one; Cloud drops its keys and blocks the id for 24 h. |
| `POST /api/cloud/keysync/machines/:machineId/revoke` | Record a signed revocation `{ revocation: { machineId, revokedBy, epoch, sig, ... } }`. Cloud judges nothing (machines verify signatures and the rules), so ANY registered machine of the account may post one, whatever state Cloud shows for it (a machine Cloud already shows as revoked can still post, so a mutual revocation lands from both sides). Records are an append-only list per target machine, deduped by `sig`, at most 3 per revoker and target (409 `too_many_revocations`). Reply `{ machine, recorded, duplicate, stateChanged }` (201 when recorded, 200 for a duplicate). Cloud's own delivery state changes as before only when the poster is trusted in Cloud or is the target itself, and the first machine only by itself: the target becomes `revoked` and its waiting envelopes are deleted. A revocation from any other poster is recorded and changes nothing else. `GET machines` returns every machine's `revocations` (oldest first; `revocation` stays as the first one for older clients), so a machine that joins later sees both sides. Certificates have no such list: only trusted approvers matter and a revoked approver's certificates are void. |
| `POST /api/cloud/keysync/envelopes` | Batch of envelopes from one sender. Cloud checks size (8 KB each, 50 per call), that the sender is `trusted`, and that each recipient is `trusted`; it cannot check the content. |
| `GET /api/cloud/keysync/envelopes?limit=&after=<cursor>` | Every envelope for the caller that has not been acked, oldest first, a page of `limit` at a time; the reply has `envelopes[{cursor, envelope}]`, `hasMore` and `waiting` (how many are un-acked in all). Safe without a cursor: ack deletes, so a plain read (no `after`) can never miss one, even when two Cloud nodes' clocks differ and an envelope is stamped earlier than one already read. `after` is only an optional hint to skip what the client has read; clients ack (and dedupe by envelope `id`) before relying on it, and a plain read is the source of truth. |
| `POST /api/cloud/keysync/envelopes/ack` | Delete delivered envelopes. |
| `DELETE /api/cloud/keysync` | Delete all sync data of the account (the owner's "forget everything"). |

Callers: machine tokens only (a portal session gets 403 `machine_token_required`: it cannot hold keys). The caller's `machineId` is the `deviceId` claim of the access token when it has one, else the `X-Device-Id` header; a path or `from.machineId` that differs is 403. **Accepted risk (2026-12-02):** Cloud-issued access tokens (sign-in, device pairing and refresh in crewly-auth `cloud-auth.service.ts`) carry no `deviceId` claim today (only the local refresh fallback of the app adds one), so for these tokens the machine id is caller-chosen and a refusal would break every machine. Impact is denial of service only: someone holding an account token can act as a trusted machine id towards Cloud (read or ack its waiting ciphertext, delete the circle, mark a machine revoked or trusted in Cloud's own records, overwrite a pending machine's keys). It cannot read a value, make a machine trust anything or have anything applied, because every machine verifies every signature and the trust chain locally and Cloud's state is never the source of trust. Follow-up that removes the risk: Cloud puts the pairing's `deviceId` into the tokens it mints, then keysync refuses a token without the claim; not part of v1. `DELETE /api/cloud/keysync` needs a trusted machine, or no trusted machine to exist.

Limits and abuse controls: at most 20 machines per account; rate limits through the existing `rate-limit.service`; 429 with `Retry-After`; request bodies capped. Tier gating is open (question 1).

Delivery uses polling (every 60 s and on start/after a local change) in PR 1; the relay's websocket can carry a "you have mail" nudge later. A sync outage never blocks Settings: it is queued and retried; local saves always succeed.

## 7. Threat model

| # | Threat | What the attacker gets | Mitigation / accepted risk |
| --- | --- | --- | --- |
| T1 | Stolen Cloud account (password, tokens) | Can register a pending machine, read public data and ciphertext, delete envelopes (denial of sync). | Cannot read values (needs a machine private key). A new machine receives nothing until a trusted machine approves it after the owner compares fingerprints; approval is a machine signature, not a login. Accepted: denial of sync (including acting as any machine id towards Cloud, section 6), metadata. Owners see "new machine waiting" and can reject; rejected id is blocked for 24 h. |
| T2 | Crewly Cloud operator / database dump / insider | Everything in section 6. | Only ciphertext and public keys exist there. Cannot add a machine to the circle (certificates must chain to a trusted machine, checked locally). Can withhold or reorder envelopes, and can list the record log in any order or show different machines different orders: trust never depends on Cloud's order (section 3.2 rule 1: each machine evaluates its own append-only record in the order it first saw things, new records are sorted deterministically, and a record signed by a machine revoked in the same batch follows that revocation and is void whatever its signed time or Cloud position). Withholding a revocation is a CONFIDENTIALITY risk, not only liveness: machines that never learn of it keep sealing NEW key values to the lost machine. Mitigations: the revoker also sends the signed revocation to every trusted machine in an envelope (a withholding Cloud then has to drop that too, and the receivers still ask for it: a machine that is missing an envelope `seq` from a sender notices the gap and shows "updates are missing"); the machine list on every machine shows last-seen per machine, so the owner can see a lost machine is gone everywhere. Residual risk, accepted and stated: until every online machine has pulled the revocation, new values can still be sealed to the revoked machine; the owner should rotate keys after revoking (T5). Can inject an envelope only by forging a trusted machine's Ed25519 signature: impossible without its key. A malicious server swapping a pending machine's public key between registration and approval is caught by the fingerprint compare. |
| T3 | Traffic and metadata analysis | When keys change, how many machines, approximate counts. | Padding to 512 B hides lengths. Timing and counts are accepted. |
| T4 | Replay and rollback of old envelopes | Re-sets an old key value or resurrects a deleted one. | Envelope `seq` per sender must be strictly increasing; slot counters and tombstones reject older changes; AAD binds recipient and key id so an envelope cannot be re-addressed. |
| T5 | Stolen or revoked machine | A stolen unlocked machine already holds every key in plaintext in `settings.json`; revoking cannot recall them. | Revocation stops further envelopes to it and removes its trust. Accepted and stated in the UI: after revoking a lost machine, rotate the provider keys (the UI offers a checklist of providers that were synced and does not touch the keys). The attacker with the machine's private keys and a still-valid Cloud login before revocation can read envelopes sent to it until revoked; sealed to its key only. If a revocation is withheld by Cloud or by a stolen login, the revoked machine keeps receiving new values until each machine learns of it: see T2 for the direct-delivery mitigation and the residual risk. |
| T6 | Rogue machine with a valid Cloud login but no approval | Nothing (pending). | Pending machines are not sent anything. |
| T7 | Approver tricked into approving the wrong machine | Full access for the attacker machine. | Approval needs the owner to compare an 80-bit fingerprint on both screens; the approve screen shows name, and first-seen time; reject is one tap; revoke later. Accepted: owner error. |
| T8 | Cloned `device.json` / duplicated machine id | Two machines claiming one id. | Id is not trusted; Cloud refuses a different key for an existing trusted or revoked id (409 `key_mismatch`); the second machine registers under a new id. |
| T9 | Values in logs, errors, crash dumps, backups, agent context | Key disclosure. | Values only exist inside one module wrapped in a `SecretString` whose `toString`/`toJSON`/`inspect` return `***`; log lines carry slot names, counters and machine ids, never values; exact-value scrubbing (`SECRET_SCRUB_CONSTANTS`) covers settings.json; `keysync/` is excluded from backups and from team export; the credential guard already blocks agents from reading settings keys. A test captures the logger and failing-path output and asserts no value appears (negative control included). |
| T10 | Weak local storage | Private key file readable by another local user. | Directory 0700, file 0600, exact mode set after create; a startup check refuses sync if the mode is wider and repairs it. PR 1 also sets `settings.json` to 0600 on write (today it follows the umask), since synced keys land there. |
| T11 | Compromised Crewly package/update | Malicious code on a machine reads everything. | Out of scope: full local compromise defeats any local-key scheme. |
| T12 | Crypto misuse | Nonce reuse, wrong AAD, signature stripping. | Random 12-byte IV per fresh ephemeral key (one message per derived key, so no nonce reuse); fixed `info` string; signature verified before decrypt; known-answer tests and tampering tests (section 10); only Node primitives. |
| T13 | Loss of every machine | Keys are gone (Cloud cannot decrypt). | Accepted by design: no recovery code, no escrow. Owner re-enters the keys. |
| T15 | Cloud shows a joining machine a fake circle (parallel genesis and chain) | The joiner trusts the attacker's circle and seals/accepts values there. | Root pinning (section 3.2): a machine pins the genesis `keyId` and its approver chain when it joins and ignores everything that does not chain to it; a second genesis for the account is never accepted locally. Test: Cloud presents a parallel genesis and chain, nothing is sealed to it and nothing from it is applied. The first join is the one place the owner's fingerprint compare of the genesis machine protects (the approve screen names the circle's root). |
| T16 | A stolen, still-trusted machine revokes the owner's machines or approves helpers | Takes over the circle. | Revocation rules (section 3.2): evaluation order independent of Cloud (own append-only record, deterministic ordering of new records, a record signed by a machine revoked in the same batch is void whatever its signed or Cloud position; backdated certificates and a machine approved by a removed machine do not survive), void signatures by revoked signers, mutual-revocation tie-break (earlier approval wins, then lower `keyId`), genesis not revocable by others, direct delivery of revocations. Residual risk: before it is revoked, a trusted machine can approve helpers and hold every key (T5); the owner sees approvals in the machine list and revokes with the rotate checklist. |
| T14 | Sync loop or overwrite storm | Keys flapping, API errors. | `source: 'sync'` flag, equal-value suppression, counters; envelope and call rate limits. |

## 8. Settings UI (summary, design with Ava)

Settings -> API keys gets a "Key sync" block: off/on state; this machine's name and fingerprint; list of machines with state and last seen; pending machines with Approve / Reject; Revoke per machine with the rotate checklist; "Turn off on this machine"; last sync time and last error in plain words. Masked values stay masked. A key changed by sync shows "from <machine>" once. A machine not yet approved shows only the waiting state. The same actions exist as CLI commands (`crewly keysync status|approve|revoke`) for a headless machine. As built (CREW-1393 part 3): the backend serves `GET /api/keysync/status` and `POST /api/keysync/{enable,sync,approve,reject,revoke,leave}` on the local port; the CLI is `crewly keysync status|enable|sync|approve <id> --fingerprint <fp>|reject <id>|revoke <id>|leave`. `approve` is refused without the fingerprint the owner read on the other screen. The `keySync.enabled` setting is written by `enable` and `leave`; at start-up the service starts only when it is true.

## 9. Migration for machines already signed in

- Nothing changes on upgrade: sync is off. The Settings page shows a "Turn on key sync" card, explaining what travels and what does not.
- The owner turns it on on the machine with the most complete keys (it becomes genesis if the account has no sync machine). The other machines, already signed in to Cloud, register themselves automatically when the owner presses "Turn on" on them (a local action) and appear as pending on the genesis machine; no machine joins without a local press plus an approval.
- Existing local keys on a joining machine: see section 5 (account values win, local values kept 7 days).
- An existing machine with a different Cloud account than the circle's refuses to sync (key material is stored per `accountId`); signing out of Cloud pauses sync and keeps everything local; signing back in as the same account resumes.
- Rollback: "Turn off sync" on every machine, then `DELETE /api/cloud/keysync` removes everything in Cloud; local keys stay as they are.
- Feature flag in Settings (`keySync.enabled`, default off in the first release, on by default only for the card).

## 10. Test plan

Unit (crewly app): sealed box round trip; known-answer vectors for HKDF/GCM paths fixed with test keys; tamper tests (flip a bit in header, `ct`, `tag`, `sig`, wrong recipient, wrong `keyId`) all fail closed; signature before decrypt; padding; `seq` replay and reordering; counter and tombstone conflict resolution (concurrent edits converge on every order of delivery: property test over permutations); echo suppression; trust chain verification (valid, forged certificate, revoked approver, chain not rooted at genesis, cycle); root pinning (Cloud presents a parallel genesis and chain: nothing is sealed to it, nothing from it is applied, the UI shows the changed-circle state; a second genesis for the account is refused); revocation rules, one test each (a revocation signed by a revoked machine is void; approvals and revocations signed after the signer's own revocation are void and the machines it approved lose trust; mutual revocation resolves to the earlier-approved machine, ties to the lower `keyId`; the genesis machine cannot be revoked by another; a revocation withheld by Cloud still arrives in the direct signed envelope); fingerprint format; key file modes 0700/0600 and repair; masked values never overwrite a stored key; no-value-in-logs test with a negative control that proves the test can fail.

Integration: two or three in-process machines against a fake Cloud: genesis, approve, snapshot, change, delete, offline then catch-up, revoke, resync after retention, a rogue machine that is never approved receives nothing (assert on the fake Cloud's stored envelopes, and report how many envelopes were examined, never "0 checked").

crewly-services: endpoint auth, `machineId` / `deviceId` binding, per-account and size limits, TTL, ack deletes, key-replacement refusal, rate limits, "Cloud stores no plaintext" check on the stored documents of a full flow.

UI: component tests for pending, approve, reject, revoke checklist, error states; one browser run of the full flow on two local backends with test keys, with Cloud mocked or against staging; no real keys are ever used (placeholders only).

Manual before release: two real machines of the owner (mini and MacBook), test keys only (a placeholder-valued key), verify change, delete, revoke.

## 11. Split into PRs and estimates

1. **crewly-services (crewly-auth): keysync API.** Mongo collections, the endpoints of section 6, limits, tests, deploy notes. 3 days. Done first: it fixes the contract (the endpoint table is the contract; PR 2 can start in parallel against it with a fake).
2. **crewly app: core.** `keysync` module (crypto, key store, trust chain, envelope, slot counters, queue and polling), SettingsService hook with sync source flag, Cloud client, CLI commands, `settings.json` 0600, backup/team-export exclusions, feature flag, tests, spec update. 6 days.
3. **Settings UI.** Key sync block, approvals, machine list, revoke checklist, error states, feature-map row and tests. 3 days (design input from Ava first, 0.5 day).
4. **Rollout and end-to-end check** on two real machines, docs, CHANGELOG, owner walkthrough. 1 day.

Total about 13 working days of one developer; about 8-9 calendar days with PRs 1 and 2 in parallel (two developers). Release only after Steve's approval of the walkthrough.

## 12. Decisions on the open questions (Sam, 2026-12-02)

1. Plan gating: all signed-in accounts for now. This is a pricing default that Steve can change later.
2. Retention of undelivered envelopes: 30 days.
3. Local values overwritten at join: kept 7 days in `replaced.json` (0600); the UI tells the owner they exist and when they are deleted.
4. Approval from the phone: not in v1 (only a machine can sign).
5. OS keychain for the private half: later, separate PR.
