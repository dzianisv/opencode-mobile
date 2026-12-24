# Byte-bound retention (#331)

Merged in PR #342 (`3a876d7`). Design record: [#331 Rev 9](https://github.com/dzianisv/opencode-mobile/issues/331#issuecomment-7454470422) + amendments [7473164563](https://github.com/dzianisv/opencode-mobile/issues/331#issuecomment-7473164563), [7535719182](https://github.com/dzianisv/opencode-mobile/issues/331#issuecomment-7535719182). This page is the shipped architecture; numbers below are read from code on `main`, not copied from the design.

## Problem

Sentry OPENCODE-MOBILE-5 (OOM): message bodies of 49–167 MiB were read as one whole-body `byte[]` in the Java heap, then as one JS string and one parsed graph, on a 256 MiB heap. One huge tool output or file part could kill the app before any cap ran. Retention is now bounded at every stage: no stage materializes an unbounded body, string, graph, store window, or render pass.

## Data flow

```mermaid
flowchart LR
  A["expo/fetch streaming<br/>sink queue ≤1 MiB ack window"] --> B["capped JSON tokenizer<br/>row ≤2 Mi content + 512 Ki structural<br/>≤20,000 nodes/row"]
  B --> C["per-part shaping<br/>≤2,000 nodes/part, ≤20,000/msg<br/>head+marker+tail caps"]
  C --> D["store ladder<br/>page ≤80,000 nodes / 4 Mi chars<br/>store ≤420,000 nodes / 12 Mi chars"]
  D --> E["render caps<br/>markdown ≤32 Ki chunks, tool slices 64 Ki<br/>≤2,000 chars per Text"]
  F["SSE over XHR<br/>parser cap 4 Mi chars → resync"] --> C
  G["Load-full: pageContaining<br/>target budget 4.5 Mi chars"] --> B
```

## Budgets (hierarchical: string → row → page → store)

| Scope | Chars | Nodes | Parts/rows | Code |
|---|---|---|---|---|
| Structural string | ≤1 Ki, exact-or-error | — | — | `STRUCTURAL_STRING_MAX`, `src/lib/capped-json.ts:87` |
| Row (one message, at parse) | 2 Mi content + 512 Ki structural | 20,000 | — | `capped-json.ts:84-86` |
| Part (after shaping) | per-type caps below | 2,000 | — | `PER_PART_NODE_CAP`, `src/lib/part-caps.ts:32` |
| Message (after shaping) | 512 Ki aggregate | 20,000 | ≤256 parts | `part-caps.ts:29-33` |
| Page (one fetch) | 4 Mi | 80,000 | ≤5,000 parts | `src/lib/message-merge.ts:173-175` |
| Store window | 12 Mi | 420,000 | ≤20,000 parts, ≤4,000 rows | `message-merge.ts:170-172` |
| Load-full target message | 4.5 Mi | — | non-target rows 512 Ki | `capped-json.ts:94-95`, `part-caps.ts:30` |
| v2 envelope | 64 Ki content + 512 Ki structural | 2,000 | rows count-and-discard | `capped-json.ts:91-93` |

Per-part string caps (`part-caps.ts:21-28`): text 192 Ki head + 64 Ki tail; reasoning 96 Ki + 32 Ki; tool output 128 Ki + 128 Ki; tool input 128 Ki per string, 256 Ki total; file payload 2 Mi; subtask 32 Ki; other strings 8 Ki. A capped field keeps head + truncation marker (original byte count) + tail; the marker is the user's signal that content was dropped, and Load-full re-fetches the exact part.

## Mechanisms

**Capped JSON tokenizer** (`src/lib/capped-json.ts`). Rows stream out one at a time from `expo/fetch` and are released after shaping; the parent array retains only a count. Every retained char is charged as structural or content. Structural keys are exact-or-error: over 1 Ki per string or 512 Ki per row throws `CappedParseError` (`structural-too-long` / `structural-budget`), which fails soft as a no-commit page error on REST and as the oversize sentinel on SSE — never a silently truncated id, cursor, or answer key. The structural set (`capped-json.ts:104-110`) is: `id, sessionID, messageID, partID, type, role, tool, callID, status, mime, agent, modelID, providerID, finish, next, assistantMessageID, inboxID, parentID, field, requestID, permission, action, key, value, projectID, directory, patterns, resources, save, label`. `label` is structural because the v1 question prompt submits the option label verbatim as the answer. Array elements under `patterns`/`resources`/`save` inherit structural. Object keys outside free-form subtrees are charged (≤1 Ki each). Read abort at 256 MiB (`READ_ABORT_BYTES`); depth cap 512 at parse, 32 at shaping.

**Shaping** (`src/lib/part-caps.ts`). `capPart`/`capMessageInfo` apply the per-part caps above, drop subtrees past depth 32 (charged as dropped, never retained unseen), and build objects via `defineProperty` so a `__proto__` key stays an own counted key. `stubPart` (`part-caps.ts:686`) rebuilds field-by-field — `time` as `{start,end}`, tool state as `{status,title,error:{message}}`, preview tier 256/64/16/0 chars — so no wire sub-object survives into a stub (≤40 nodes). A file part whose payload was dropped past exhaustion becomes a placeholder (filename + size, 0 payload), never a skipped row.

**Exact counters.** The store keeps `retainedChars` / `retainedNodes` / `totalParts` (`src/stores/sessions.ts:132-134`). Invariant: counter == recompute (`windowRetainedChars`/`windowRetainedNodes`, `part-caps.ts:195-205`) after every mutation. Every mutation goes through `applyCounterMutation` (`part-caps.ts:971`); a streaming `delta` that creates its target field charges +2 nodes (key + string) and `field.length` key chars in the same mutation (`part-caps.ts:1001-1003`, `message-merge.ts:124-125`). Walkers count object keys as chars and nodes, not values only.

**Store ladder** (`enforceBudget`, `message-merge.ts:337`; order pinned at `:303-305`). When a commit exceeds a budget, tiers run oldest-first until every budget holds: 1 stub → 2 info-slice + info-node-trim → 3 preview-shrink (256→64→16→0) → 4 stub-protected → 5 part-drop → 6 row-drop. Page shaping runs tiers 1–3 + 5 under page caps (`enforcePageBudget`, `:608`). Protection: temp (optimistic) rows, the exempt hydration target (`exemptIDs`), the newest real message, and the newest running message are protected at every tier (`protected123` and `protected456`, `message-merge.ts:392-397`); flight-touched ids (`protectedIDs`) are protected at tiers 1–3 only. Row-drop (tier 6) runs over all non-protected rows — it skips `protected456` (`:584`), so the protected set is never row-dropped — and closes the hostile floor (4,000 rows × 4 Ki structural info) because that protected set is small. Part-drops fold into per-message `droppedParts`, which renders the dropped-parts marker with a Load affordance.

**Load-full / `pageContaining`.** A truncated or stubbed part shows Load-full; the SDK locates the containing page (`pageContaining`, `src/lib/sdk.ts:577`, `src/lib/sdk-v1.ts:684`) and re-parses it in tokenizer target mode: the target part gets a reserved 3 Mi head + 1 Mi tail window inside the 4.5 Mi target budget, non-target rows share 512 Ki. The hydration commit (`message-merge.ts:1131`) replaces fetched copies under the same ladder, so Load-full cannot re-break the store bound. A failed hydration (page not found, non-commit decision, or fetch error) sets `couldntLoad` for the part/message, and every affordance that offered the load — tool card, reasoning marker, markdown marker, user-text marker, stub row, dropped-parts marker — renders the couldn't-load note in that same affordance area, so a still-truncated part never fails silently.

**SSE cap + resync** (`src/lib/sse.ts`, `src/lib/sse-xhr.ts`). Transport is XHR progressive streaming (#341); generators feed `SSEParser` in ≤256 Ki-char pieces. Parser cap `SSE_MAX_BUFFER_CHARS` = 4 Mi chars (`sse.ts:25`): an incomplete line past cap + 6, or a `data:` payload over 4 Mi, drops the event, discards until the blank line, and reports `oversizeDropped` once per event. Payloads ≤4 Mi parse through the capped tokenizer under payload budgets; a `CappedParseError` yields `sse.oversize-dropped`. The sentinel feeds `createOversizeResync` (`sse.ts:212`) — coalesced refresh of busy sessions + current session, dirty-flag re-run, bounded retry. A stream ending mid-line (held line beyond a lone CR, not parent abort, not already discarding) also yields the sentinel once (`hasUnterminatedLine`). XHR transport bounds sit above the parser cap so under-cap events direct-apply: soft reconnect limit 4,718,592 chars (4 Mi + 512 Ki, `sse-xhr.ts:51`), hard limit 5,242,880 (`:68`).

**Guarded fetch + capped fallback** (`src/lib/guarded-fetch.ts`). All API bodies read via `expo/fetch` streaming, never the RN Blob-backed global `fetch` (the whole-body `byte[]` OOM path). Timer spans headers + body. Non-message reads cap at 16 MiB (`GUARDED_READ_CAP:24`); error bodies read a 64 KiB prefix. When no streaming reader exists, the fallback trusts `Content-Length` ≤ 8 MiB (`FALLBACK_BODY_CAP:25`) and refuses absent/over-cap lengths (gzip strips the header, so gzip bodies refuse — by design). `EXPO_PUBLIC_FORCE_CAPPED_FALLBACK=1` forces the fallback seam for tests. The v1 fallback load-older path refuses windows whose wire estimate exceeds 32 MiB (`FALLBACK_REFUSAL_BYTES`, `message-merge.ts:177`). The expo/fetch native sink is patched (`patches/expo+54.0.34.patch`, applied by `patch-package` at postinstall): one lock over queue/finalize, sink queue + unacknowledged window bounded at 1 MiB (`MAX_QUEUED_BYTES`), 256 KiB pump chunks — without it the native queue ahead of JS is unbounded and invisible to every JS cap.

**Render caps** (compose with #340 per-Text bounds, #345 list batching, #320 compact modes: #331 decides the reveal window, #340 decides the measure inside it). Markdown renders fence-aware chunks (`src/lib/markdown-chunks.ts`): cap 128 Ki default (`MARKDOWN_CHUNK_MAX:17`), 32 Ki in the render path (`CHUNK_CAP`, `src/components/markdown/Markdown.tsx:479`); an in-fence split closes the fence and reopens it bounded (marker ≤64 chars) so each chunk renders its code as code. CodeBlock: initial 100 lines (`MAX_INITIAL_LINES`, `src/lib/text-bounds.ts:38`), +400 lines per tap, each line via lossless `chunkText` (≤2,000 chars per `<Text>`, `MAX_TEXT_CHARS:33`); copy returns raw code + truncation marker. Tool detail bodies: 64 Ki display slices (`DISPLAY_SLICE_CAP`, `part-caps.ts:37`, head/marker/tail); reasoning reveals in 32 Ki steps (`STEP`, `src/components/chat/ReasoningBlock.tsx:19`) rendered as chunked Texts; text-selection sheet caps at 256 Ki (`SHEET_TEXT_CAP`, `part-caps.ts:38`). Truncation markers and copy contracts are preserved through every composition.

## Invariants a future change must preserve

| Invariant | Enforced | Tested |
|---|---|---|
| No whole-body materialization: bodies stream; fallback only under 8 MiB Content-Length | `guarded-fetch.ts`, `patches/expo+54.0.34.patch` | `src/lib/guarded-fetch.test.ts`; harness hp8a–hp8c |
| Structural strings exact-or-error, incl. `label`; overflow = no-commit / sentinel, never silent truncation | `capped-json.ts:104-110,1100-1103` | `src/lib/capped-json.test.ts` (A1 label legs) |
| Every retained char/node counted, keys included; depth >32 dropped-and-charged | `part-caps.ts` walkers, `WALK_DEPTH_MAX:126` | `part-caps.test.ts` (long-key, depth-40, `__proto__` legs) |
| Counter == recompute after every mutation, incl. field-creating delta (+2 nodes, +key chars) | `applyCounterMutation` `part-caps.ts:971` | `message-merge.test.ts` A6 property + delta legs |
| Ladder order stub → info-slice → preview-shrink → stub-protected → part-drop → row-drop; row-drop runs over all non-protected rows (protected set never row-dropped) and closes the hostile floor | `enforceBudget` `message-merge.ts:337` | `message-merge.test.ts` A3/A4 |
| Stub ≤40 nodes, field-by-field rebuild, no wire sub-object copied | `stubPart` `part-caps.ts:686` | `part-caps.test.ts` hostile-`time` leg |
| SSE: 4 Mi parser cap, drop + discard-to-blank-line, sentinel once per event, exact recovery at next boundary | `sse.ts:25,93-133` | `src/lib/sse.test.ts`; hp4/hp4b |
| Under-cap SSE events direct-apply (transport soft limit > parser cap); mid-line stream end yields sentinel | `sse-xhr.ts:51,68` | `sse.test.ts`, `session-list.integration.test.ts` |
| Load-full stays inside budgets (target 4.5 Mi, ladder on commit) | `sdk.ts:577`, `message-merge.ts:1131` | hp1–hp3 harness legs |
| Render: chunk ≤ cap incl. fence reopen; `chunkText` lossless; copy = raw + marker | `markdown-chunks.ts`, `text-bounds.ts:131` | `markdown-chunks.test.ts`, `wide-content-wrap.regression.test.ts` |

Emulator proof: `.maestro/flows/hp1..hp8c` via `validate-331-hugepart.yml`, bounds graded by `scripts/assert-hugepart.mjs` (Java peak ≤160 MiB, PSS ≤350 MiB). Acceptance A1–A15 mapping: PR #342 body.

## Residual

Shipped-build Sentry watch (A14) is still open: #331 closes only when a shipped build shows no OPENCODE-MOBILE-5 recurrence — the code above is merged, the watch is the remaining gate.
