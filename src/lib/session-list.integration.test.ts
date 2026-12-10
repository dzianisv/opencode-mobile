// Integration test for the "global recent sessions" feature.
//
// Unlike session-list.test.ts (pure logic, injected fakes), this stands up the
// real mock opencode server over HTTP and drives loadSessionList through the
// SAME transport shape sdk.ts wires in production (fetch /experimental/session
// first, fall back to /session on 404). It proves the feature works end-to-end
// across the HTTP boundary: the Recent Sessions list is populated globally —
// every session across every directory — WITHOUT the user picking a folder.
//
// Run: node --test src/lib/session-list.integration.test.ts
//
// This file also hosts the v2 SSE transport tests for #189/#186 (bottom):
// the events store itself (zustand + react-native AppState) cannot run under
// node --test, so the store's first-event/dedupe logic is covered by
// typecheck + review — these tests prove the /api/event endpoint the store
// reads from actually streams, heartbeats, and broadcasts over real HTTP.

import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"
import http from "node:http"
import https from "node:https"
import {
  createMockOpencodeServer,
  DEFAULT_DIRECTORY,
  SEED_PARENT_SESSION_ID,
  SEED_PARENT_TITLE,
  SEED_CHILD_DONE_ID,
  SEED_CHILD_DONE_TITLE,
  SEED_CHILD_IDLE_ID,
  SEED_CHILD_IDLE_TITLE,
} from "../../tests/fixtures/mock-opencode-server.ts"
import { loadSessionList, legacySessionQuery, type SessionListTransport } from "./session-list.ts"
import { formatSessionCost, sessionCost, sessionCostText } from "./session-cost.ts"
import { selectChildren } from "./session-children.ts"
import { SSEParser, SSE_LIVENESS_EVENT_TYPE, SSE_OVERSIZE_DROPPED_EVENT_TYPE } from "./sse.ts"
import type { Client } from "./sdk"

// Bridge for the generator-level SSE tests below. Three platform gaps keep
// the SDK from importing under plain `node --test` as-is:
//
// 1. sdk.ts / sdk-v1.ts use extensionless Metro-style relative imports.
//    This resolve hook — registered before the dynamic `import("./sdk.ts")`
//    in those tests — resolves them to their `.ts` files. No package.json /
//    test-script change, no new files. `mock.module` cannot do this: it
//    needs `--experimental-test-module-mocks`, which the test script does
//    not pass.
// 2. The SSE transport (sse-xhr.ts, #336) drives the platform
//    XMLHttpRequest, which Node does not provide. NodeXMLHttpRequest below
//    implements that platform primitive over real HTTP — progressive
//    responseText, readyState/status at headers, progress/load/error/abort
//    events — so the tests exercise the production transport, parser, and
//    generators against the real mock server. Only the platform object is
//    supplied by the test environment.
// 3. Guarded API reads ride `expo/fetch` (#331 §1.6), which has no resolver
//    outside Metro. The hook redirects it to a module re-exporting the
//    global fetch (WinterCG-compatible, streams ReadableStream), exactly
//    what the guarded transport needs under Node.
register(
  "data:text/javascript,export async function resolve(specifier, context, nextResolve) { if (specifier === 'expo/fetch') { return { url: 'data:text/javascript,export const fetch = globalThis.fetch;', shortCircuit: true }; } try { return await nextResolve(specifier, context); } catch (e) { if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\\.[a-z]+$/i.test(specifier)) { return nextResolve(specifier + '.ts', context); } throw e; } }",
)

class NodeXMLHttpRequest {
  readyState = 0
  status = 0
  responseText = ""
  onreadystatechange: (() => void) | null = null
  onprogress: (() => void) | null = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null

  private method = "GET"
  private url = ""
  private headers: Record<string, string> = {}
  private request: http.ClientRequest | null = null
  private aborted = false

  open(method: string, url: string) {
    this.method = method
    this.url = url
    this.readyState = 1
    this.onreadystatechange?.()
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }

  send() {
    const lib = this.url.startsWith("https:") ? https : http
    const decoder = new TextDecoder()
    const request = lib.request(this.url, { method: this.method, headers: this.headers }, (response) => {
      this.status = response.statusCode ?? 0
      this.readyState = 2
      this.onreadystatechange?.()
      response.on("data", (chunk: Buffer) => {
        if (this.aborted) return
        this.responseText += decoder.decode(chunk, { stream: true })
        this.readyState = 3
        this.onreadystatechange?.()
        this.onprogress?.()
      })
      response.on("end", () => {
        if (this.aborted) return
        this.responseText += decoder.decode()
        this.readyState = 4
        this.onreadystatechange?.()
        this.onload?.()
      })
      response.on("error", () => {
        if (!this.aborted) this.onerror?.()
      })
    })
    this.request = request
    request.on("error", () => {
      if (!this.aborted) this.onerror?.()
    })
    request.end()
  }

  abort() {
    if (this.aborted) return
    this.aborted = true
    this.request?.destroy()
    this.readyState = 4
    this.onreadystatechange?.()
    this.onabort?.()
  }
}

;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = NodeXMLHttpRequest


const PORT = 45071
let mock: ReturnType<typeof createMockOpencodeServer>
let base: string

before(async () => {
  // --seed-sessions pre-populates two sessions in two DIFFERENT directories:
  //   seed-default -> /mock/project        (updated now-120s)
  //   seed-other   -> /mock/project/other-dir (updated now-60s, more recent)
  mock = createMockOpencodeServer({ port: PORT, seedSessions: true })
  await mock.listen()
  base = mock.url
})

after(async () => {
  await mock.close()
})

// The exact transport sdk.ts builds in production: prefer the global
// experimental endpoint, signal fallback (null) only on 404.
function realTransport(baseUrl: string): SessionListTransport {
  return {
    getExperimental: async () => {
      const r = await fetch(`${baseUrl}/experimental/session`, { headers: { Accept: "application/json" } })
      if (r.status === 404) return null
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    },
    getLegacy: async (query) => {
      const r = await fetch(`${baseUrl}/session${query}`, { headers: { Accept: "application/json" } })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    },
  }
}

test("global sessions: lists sessions from EVERY directory without picking a folder", async () => {
  const sessions = await loadSessionList(realTransport(base), { roots: true, limit: 50 })

  // Both directories are represented — this is the whole feature.
  const ids = sessions.map((s) => s.id)
  assert.ok(ids.includes("seed-default"), "session from /mock/project must appear")
  assert.ok(ids.includes("seed-other"), "session from /mock/project/other-dir must appear")
  assert.equal(sessions.length, 2)

  const dirs = new Set(sessions.map((s) => s.directory))
  assert.equal(dirs.size, 2, "sessions span two distinct directories (global, not directory-scoped)")

  // Most-recently-updated first: seed-other (now-60s) before seed-default (now-120s).
  assert.equal(sessions[0].id, "seed-other")
  assert.equal(sessions[1].id, "seed-default")
})

test("hit the experimental endpoint, not the directory-scoped one", async () => {
  // Proves WHY the feature was needed: a plain directory-less GET /session
  // (no ?roots, no x-opencode-directory header) is directory-scoped and returns
  // ONLY the default directory's session — the old behavior that left the list
  // empty/partial until a folder was chosen.
  const scoped = await (await fetch(`${base}/session`)).json()
  assert.equal(scoped.length, 1, "directory-scoped /session returns only the default dir")
  assert.equal(scoped[0].id, "seed-default")

  // The global endpoint returns everything.
  const global = await (await fetch(`${base}/experimental/session`)).json()
  assert.equal(global.length, 2, "/experimental/session returns all sessions globally")
})

test("older servers (404 on /experimental/session) fall back to /session and still list globally", async () => {
  // Simulate a server that predates /experimental/session: getExperimental
  // resolves null (as it would on a 404), forcing the legacy path.
  const legacyTransport: SessionListTransport = {
    getExperimental: async () => null,
    getLegacy: async (query) => {
      const r = await fetch(`${base}/session${query}`, { headers: { Accept: "application/json" } })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    },
  }

  const sessions = await loadSessionList(legacyTransport, { roots: true, limit: 50 })
  // The mock's /session?roots=true returns all sessions, so the fallback still
  // produces a global list on old servers.
  assert.equal(sessions.length, 2)
  assert.deepEqual(new Set(sessions.map((s) => s.id)), new Set(["seed-default", "seed-other"]))
  // Sanity: the legacy query we sent is the exact one the old code sent.
  assert.equal(legacySessionQuery({ roots: true, limit: 50 }), "?roots=true&limit=50")
})

// Session rename (#295) — the long-press Rename menu in the sessions list
// (app/(tabs)/index.tsx submitRename) calls client.session.update, which on
// v1 is PATCH /session/:id { title }. Drives the REAL v1 client over HTTP
// against the mock and proves the round-trip the switcher depends on: the
// renamed title is what a re-list returns, so the list shows the new name
// after the rename (the list itself then just re-renders the re-loaded rows).
// Renames seed-default (DEFAULT_DIRECTORY, so the directory-less client may
// PATCH it — the mock enforces the same per-directory scoping as GET), and
// leaves time.updated alone so the most-recent-first order above is stable.
test("rename (#295): PATCH title via the real v1 client, re-list shows the new title", async () => {
  const { createClient } = await import("./sdk.ts")
  const client = createClient({ baseUrl: base, api: "v1" })

  const renamed = await client.session.update("seed-default", { title: "Renamed Session" })
  assert.equal(renamed.id, "seed-default")
  assert.equal(renamed.title, "Renamed Session")

  // The list the switcher renders reflects the rename — no stale title.
  const sessions = await loadSessionList(realTransport(base), { roots: true, limit: 50 })
  const byId = new Map(sessions.map((s) => [s.id, s]))
  assert.equal(byId.get("seed-default")?.title, "Renamed Session")
  assert.equal(byId.get("seed-other")?.title, "Cross-Project Session")
})

// Subagent children (#187) — the session.created routing itself lives in the
// RN-only events store, which plain node --test cannot load, and the mock
// emits no session.created broadcast (nor can any UI create a child), so the
// live routing branch has no automated cover in this slice: it is verified by
// inspection, and the rendered section is covered by
// .maestro/flows/subagents.yaml. What this block DOES prove across the real
// HTTP boundary is the data path the section and the leak-closure depend on:
// the pool carries children with parentID (OQ1 at the app boundary),
// selectChildren isolates one parent's children (AC1), and the roots list
// excludes children (AC3, load path).
describe("subagent children: pool carries children, roots list stays roots-only", () => {
  const PORT = 45072
  let subMock: ReturnType<typeof createMockOpencodeServer>
  let subBase: string

  before(async () => {
    // --seed-subagents pre-populates one parent + two children, all in
    // DEFAULT_DIRECTORY (/mock/project):
    //   seed-parent     (updated now-60s)
    //   seed-child-done (parentID seed-parent, agent explore,
    //                    model opencode/deepseek-v4-flash-free,
    //                    time.idle set, updated now-30s, newest)
    //   seed-child-idle (parentID seed-parent, no agent/model/idle,
    //                    updated now-45s)
    subMock = createMockOpencodeServer({ port: PORT, seedSubagents: true })
    await subMock.listen()
    subBase = subMock.url
  })

  after(async () => {
    await subMock.close()
  })

  test("pool: the global list carries children with parentID set (OQ1)", async () => {
    const pool = await loadSessionList(realTransport(subBase))
    const byId = new Map(pool.map((s) => [s.id, s]))
    assert.equal(pool.length, 3)
    assert.equal(byId.get(SEED_CHILD_DONE_ID)?.parentID, SEED_PARENT_SESSION_ID)
    assert.equal(byId.get(SEED_CHILD_IDLE_ID)?.parentID, SEED_PARENT_SESSION_ID)
    assert.equal(byId.get(SEED_PARENT_SESSION_ID)?.parentID, undefined)
  })

  test("selectChildren (AC1): isolates one parent's children, newest-first", async () => {
    const pool = await loadSessionList(realTransport(subBase))
    const children = selectChildren(pool, SEED_PARENT_SESSION_ID)
    assert.deepEqual(
      children.map((s) => s.id),
      [SEED_CHILD_DONE_ID, SEED_CHILD_IDLE_ID],
    )
    assert.equal(children[0].title, SEED_CHILD_DONE_TITLE)
    assert.equal(children[1].title, SEED_CHILD_IDLE_TITLE)
  })

  test("selectChildren (AC1): child rows carry agent/model where the server provides them", async () => {
    const pool = await loadSessionList(realTransport(subBase))
    const children = selectChildren(pool, SEED_PARENT_SESSION_ID)
    const done = children.find((s) => s.id === SEED_CHILD_DONE_ID)
    assert.equal(done?.agent, "explore")
    assert.deepEqual(done?.model, { providerID: "opencode", modelID: "deepseek-v4-flash-free" })
    assert.ok(done?.time?.idle != null, "done child carries time.idle")
    const idle = children.find((s) => s.id === SEED_CHILD_IDLE_ID)
    assert.equal(idle?.agent, undefined)
    assert.equal(idle?.model, undefined)
  })

  test("roots list (AC3): roots:true excludes children at load time", async () => {
    const sessions = await loadSessionList(realTransport(subBase), { roots: true, limit: 50 })
    assert.deepEqual(
      sessions.map((s) => s.id),
      [SEED_PARENT_SESSION_ID],
    )
    assert.ok(sessions.every((s) => !s.parentID), "no parentID row reaches the root list")
    assert.equal(sessions[0].title, SEED_PARENT_TITLE)
  })
})
// --- v2 SSE stream (/api/event) — liveness transport coverage (#189/#186) ---
//
// Transport-level only: subscribes over real HTTP, parses frames with the
// production SSEParser, and asserts the two properties the client's liveness
// logic depends on — (1) bytes keep arriving (the 45s idle watchdog in
// src/lib/sse-xhr.ts treats ANY bytes as proof of life, so a stream
// that never emits bytes is indistinguishable from a dead one), and (2)
// lifecycle broadcasts actually reach subscribers (the events store flips
// `connected`/`transport` to live on the first received event, so a stream
// that never delivers an event would never read as live).
//
// The generator-level tests below (collectGeneratorEvents) go one layer up:
// they drive the REAL client.global.events generator — the exact code path
// the events store consumes — against the mock server, and assert a quiet
// stream yields the liveness-only event. Before the Finding 1 fix the
// generator yielded nothing on a quiet stream (server.connected is dropped
// by the translator, heartbeats are comments), so these tests fail on the
// old code: no yield within the wait, and an empty type list.

async function collectSse(
  url: string,
  durationMs: number,
  trigger?: () => Promise<void>,
): Promise<{ raw: string; frames: Array<Record<string, unknown>> }> {
  const controller = new AbortController()
  const response = await fetch(url, { headers: { Accept: "text/event-stream" }, signal: controller.signal })
  assert.equal(response.status, 200, `GET ${url} must open the SSE stream`)
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/)

  const parser = new SSEParser()
  const decoder = new TextDecoder()
  const frames: Array<Record<string, unknown>> = []
  let raw = ""
  const reader = response.body!.getReader()
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        raw += text
        for (const data of parser.push(text).payloads) frames.push(JSON.parse(data) as Record<string, unknown>)
      }
    } catch {
      // Expected: aborting the fetch below rejects the pending read.
    }
  })()
  if (trigger) await trigger()
  await new Promise((resolve) => setTimeout(resolve, durationMs))
  controller.abort()
  await pump
  return { raw, frames }
}

test("v2 /api/event: stream opens, server.connected arrives, heartbeat bytes keep arriving", async () => {
  const { raw, frames } = await collectSse(`${base}/api/event`, 4500)

  assert.ok(
    frames.some((f) => f.type === "server.connected"),
    "a server.connected data frame must arrive on subscribe",
  )
  // Heartbeat comment frames every 2s — the bytes the idle watchdog watches
  // for. If the bug were present (a stream that opens but never emits), this
  // fails: no `: ping` in 4.5s of wall time.
  assert.match(raw, /: ping/, "heartbeat comment frames must arrive within a few seconds")
  assert.ok(
    frames.every((f) => typeof f.type === "string" && "data" in f),
    "v2 frames are {type, data} shaped (see V2EventTranslator)",
  )
})

test("v2 /api/event: execution lifecycle broadcasts reach subscribers in order", async () => {
  const created = (await (
    await fetch(`${base}/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  ).json()) as { id: string }

  const { frames } = await collectSse(`${base}/api/event`, 5000, async () => {
    const res = await fetch(`${base}/session/${created.id}/prompt_async`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "hi" }] }),
    })
    assert.equal(res.status, 200, "prompt_async must be accepted")
  })

  const types = frames.map((f) => f.type as string)
  assert.ok(types.includes("session.execution.started"), "execution start must broadcast over /api/event")
  assert.ok(types.includes("session.execution.succeeded"), "execution success must broadcast over /api/event")
  assert.ok(
    types.indexOf("session.execution.started") < types.indexOf("session.execution.succeeded"),
    "started must precede succeeded",
  )
  // The lifecycle frames carry the session they belong to.
  const started = frames.find((f) => f.type === "session.execution.started")
  assert.equal((started?.data as { sessionID?: string } | undefined)?.sessionID, created.id)
})

// --- Generator-level liveness (Finding 1) ---------------------------------
//
// Drive the REAL client.global.events generator — the exact code path the
// events store consumes — against the mock server. A quiet stream (subscribe
// frame + heartbeats only, no session events) must yield the liveness-only
// event: that yield is what flips the store to `live`, resets the backoff,
// and triggers the post-reconnect resync. Pre-fix the generator yielded
// nothing here, so the first assertion fails on the old code.

async function collectGeneratorEvents(
  client: Client,
  durationMs: number,
  trigger?: () => Promise<void>,
): Promise<string[]> {
  const controller = new AbortController()
  const gen = client.global.events(controller.signal)
  const types: string[] = []
  let notifyFirst: () => void = () => {}
  const firstYield = new Promise<void>((resolve) => {
    notifyFirst = resolve
  })
  const pump = (async () => {
    try {
      for await (const event of gen) {
        types.push(event.type)
        if (types.length === 1) notifyFirst()
      }
    } catch {
      // Expected: aborting below ends the generator.
    }
  })()
  // Wait for the subscription to be established (first yield) before
  // triggering: a broadcast sent before the dial completes is missed, and
  // SSE does not replay. Times out loudly if the generator never yields —
  // which is exactly Finding 1 on the old code.
  await Promise.race([
    firstYield,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("generator never yielded — no liveness on a quiet stream")), 5000),
    ),
  ])
  if (trigger) await trigger()
  await new Promise((resolve) => setTimeout(resolve, durationMs))
  controller.abort()
  await Promise.race([pump, new Promise((resolve) => setTimeout(resolve, 2000))])
  return types
}

test("v2 client.global.events: quiet stream yields liveness without any session event", async () => {
  const { createClient } = await import("./sdk.ts")
  const client = createClient({ baseUrl: base })
  const types = await collectGeneratorEvents(client, 3000)

  assert.ok(types.length >= 1, "generator must yield on a quiet stream (server.connected + heartbeats only)")
  assert.ok(
    types.every((t) => t === SSE_LIVENESS_EVENT_TYPE),
    `quiet stream must yield only liveness, got: ${types.join(",")}`,
  )
})

test("v1 client.global.events: quiet stream yields liveness without any session event", async () => {
  const { createClient } = await import("./sdk.ts")
  const client = createClient({ baseUrl: base, api: "v1" })
  const types = await collectGeneratorEvents(client, 3000)

  assert.ok(types.length >= 1, "generator must yield on a quiet v1 stream (: connected comment + heartbeats only)")
  assert.ok(
    types.every((t) => t === SSE_LIVENESS_EVENT_TYPE),
    `quiet v1 stream must yield only liveness, got: ${types.join(",")}`,
  )
})

test("v2 client.global.events: lifecycle events still flow through the generator", async () => {
  const { createClient } = await import("./sdk.ts")
  const client = createClient({ baseUrl: base })
  const created = (await (
    await fetch(`${base}/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  ).json()) as { id: string }

  const types = await collectGeneratorEvents(client, 5000, async () => {
    const res = await fetch(`${base}/session/${created.id}/prompt_async`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "hi" }] }),
    })
    assert.equal(res.status, 200, "prompt_async must be accepted")
  })

  // execution.started/succeeded translate to session.status busy/idle.
  assert.ok(types.includes("session.status"), `lifecycle must reach the generator, got: ${types.join(",")}`)
  // And the liveness yield must not have swallowed them — both kinds flow.
  assert.ok(types.includes(SSE_LIVENESS_EVENT_TYPE), `liveness must still be yielded, got: ${types.join(",")}`)
})

// --- New session defaults to the server default directory (#291) -----------
//
// The app's default create path (FAB tap, and the New Session modal's primary
// button) calls session.create with NO directory: the server must place the
// session in its own default directory, matching the terminal app, instead of
// forcing the user through the directory form on every new session. The
// directory choice stays available as an optional/advanced path — a
// directory-scoped client still creates in the directory it was given.
// These tests drive the REAL v1 client against the mock server over HTTP
// (same pattern as the liveness tests above). The modal's collapsed-by-default
// disclosure itself is RN-only and not runnable under node --test, so it is
// covered by typecheck + review and by .maestro/flows/directory-picker.yaml
// (which now expands the disclosure before asserting on its contents).
//
// Appended at the end of the file on purpose: the tests above assert exact
// session counts on the shared mock, and these creates add sessions to it.
describe("new session defaults to server default directory (#291)", () => {
  test("create with no directory lands in the server default directory", async () => {
    const { createClient } = await import("./sdk.ts")
    const client = createClient({ baseUrl: base, api: "v1" })
    const created = await client.session.create({})
    assert.ok(created.id, "create must return a session id")
    assert.equal(
      created.directory,
      DEFAULT_DIRECTORY,
      "a directory-less create must land in the server default, not require a picked folder",
    )
  })

  test("directory-scoped create still honors an explicitly chosen directory", async () => {
    const { createClient } = await import("./sdk.ts")
    const otherDir = "/mock/project/other-dir"
    const client = createClient({ baseUrl: base, api: "v1", directory: otherDir })
    const created = await client.session.create({})
    assert.ok(created.id, "create must return a session id")
    assert.equal(
      created.directory,
      otherDir,
      "the optional/advanced directory choice must still scope the new session",
    )
  })
})

// --- Session cost (#293) ---------------------------------------------------
//
// The header cost is the sum of Message.cost over assistant messages, so
// this test proves the cost actually arrives over the wire: drive the REAL
// v1 client.global.events generator against the mock server, trigger a
// prompt, and assert the assistant message.updated carries the cost the
// mock reply reports — then assert the header's sum/format over exactly
// those received messages. v1, not v2: the v2 translator drops v1-shaped
// frames, and the mock broadcasts message.updated in v1 shape.

async function collectV1Events(
  client: Client,
  durationMs: number,
  trigger?: () => Promise<void>,
): Promise<Array<{ type: string; properties: Record<string, unknown> }>> {
  const controller = new AbortController()
  const gen = client.global.events(controller.signal)
  const events: Array<{ type: string; properties: Record<string, unknown> }> = []
  let notifyFirst: () => void = () => {}
  const firstYield = new Promise<void>((resolve) => {
    notifyFirst = resolve
  })
  const pump = (async () => {
    try {
      for await (const event of gen) {
        events.push(event)
        if (events.length === 1) notifyFirst()
      }
    } catch {
      // Expected: aborting below ends the generator.
    }
  })()
  // Wait for the subscription to be established (first yield) before
  // triggering: a broadcast sent before the dial completes is missed, and
  // SSE does not replay.
  await Promise.race([
    firstYield,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("generator never yielded — no liveness on a quiet stream")), 5000),
    ),
  ])
  if (trigger) await trigger()
  await new Promise((resolve) => setTimeout(resolve, durationMs))
  controller.abort()
  await Promise.race([pump, new Promise((resolve) => setTimeout(resolve, 2000))])
  return events
}

test("v1 client.global.events: assistant message.updated carries the cost the session header sums (#293)", async () => {
  const { createClient } = await import("./sdk.ts")
  const client = createClient({ baseUrl: base, api: "v1" })
  const created = (await (
    await fetch(`${base}/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  ).json()) as { id: string }

  const events = await collectV1Events(client, 5000, async () => {
    const res = await fetch(`${base}/session/${created.id}/prompt_async`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text: "hi" }] }),
    })
    assert.equal(res.status, 200, "prompt_async must be accepted")
  })

  const infos = events
    .filter((e) => e.type === "message.updated")
    .map((e) => e.properties.info as { role?: string; cost?: number; sessionID?: string })
    .filter((info) => info.sessionID === created.id && info.role === "assistant")
  assert.ok(
    infos.length >= 1,
    `assistant message.updated must arrive, got: ${events.map((e) => e.type).join(",")}`,
  )
  assert.ok(
    infos.some((info) => info.cost === 0.0143),
    `assistant message must carry the mock reply cost 0.0143, got: ${JSON.stringify(infos)}`,
  )

  // The header's exact inputs: the received messages, summed and formatted.
  const messages = infos.map((info) => ({ role: "assistant" as const, cost: info.cost }))
  assert.equal(sessionCost(messages), 0.0143)
  assert.equal(sessionCostText(messages), "$0.0143")
  assert.equal(formatSessionCost(1.5), "$1.50")
  // No priced message yet → the header renders nothing, never "$0.00".
  assert.equal(sessionCostText([]), null)
  assert.equal(sessionCostText([{ role: "user", cost: undefined }]), null)
})

// --- Stage 4 fix round: RN error-sequence + monotonic idle clock (#336) ---
//
// F1: on a network error, RN 0.81.5's XMLHttpRequest overwrites
// responseText with the error string and dispatches
// readystatechange(DONE) BEFORE error. If the transport sliced
// responseText at readyState 4, that error text would be yielded as SSE
// data; parser.push() returns [] for it, so the generators would emit a
// spurious liveness event and the events store would flip to "live" on a
// dead stream. These tests reproduce RN's exact ordering against a real
// server that flushes headers and then destroys the socket before the
// first body byte (transport offset === 0, the guaranteed-slice case).
// The production transport, parser, and generators run for real; only
// the platform XHR primitive emulates RN's documented error ordering.
//
// F2: the idle watchdog derives elapsed time from performance.now()
// (monotonic), not Date.now() (wall clock). A backward wall-clock step
// must not delay dead-stream detection. The test steps Date.now back
// 60s mid-stream against a silent server and asserts the idle timeout
// still fires promptly; on the wall-clock derivation the loop would
// wait out the step (~60s) and this test would time out instead.

class RnErrorXMLHttpRequest {
  readyState = 0
  status = 0
  responseText = ""
  onreadystatechange: (() => void) | null = null
  onprogress: (() => void) | null = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null

  private method = "GET"
  private url = ""
  private headers: Record<string, string> = {}
  private request: http.ClientRequest | null = null
  private aborted = false
  private failed = false

  open(method: string, url: string) {
    this.method = method
    this.url = url
    this.readyState = 1
    this.onreadystatechange?.()
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }

  // RN 0.81.5 error path: _response is overwritten with the error
  // string, readyState moves to DONE and readystatechange dispatches,
  // and only then does error dispatch. responseText at DONE therefore
  // returns the error string, not stream data.
  private failRn() {
    if (this.failed || this.aborted) return
    this.failed = true
    this.responseText = "Network request failed"
    this.readyState = 4
    this.onreadystatechange?.()
    this.onerror?.()
  }

  send() {
    const lib = this.url.startsWith("https:") ? https : http
    const decoder = new TextDecoder()
    const request = lib.request(this.url, { method: this.method, headers: this.headers }, (response) => {
      this.status = response.statusCode ?? 0
      this.readyState = 2
      this.onreadystatechange?.()
      response.on("data", (chunk: Buffer) => {
        if (this.aborted || this.failed) return
        this.responseText += decoder.decode(chunk, { stream: true })
        this.readyState = 3
        this.onreadystatechange?.()
        this.onprogress?.()
      })
      response.on("end", () => {
        if (this.aborted || this.failed) return
        this.responseText += decoder.decode()
        this.readyState = 4
        this.onreadystatechange?.()
        this.onload?.()
      })
      response.on("aborted", () => this.failRn())
      response.on("error", () => this.failRn())
      response.on("close", () => {
        if (!response.complete) this.failRn()
      })
    })
    this.request = request
    request.on("error", () => this.failRn())
    request.end()
  }

  abort() {
    if (this.aborted) return
    this.aborted = true
    this.request?.destroy()
    this.readyState = 4
    this.onreadystatechange?.()
    this.onabort?.()
  }
}

async function startDropServer(): Promise<{ url: string; close: () => Promise<void> }> {
  // Real HTTP server that flushes SSE headers, then destroys the socket
  // before any body byte — the mid-stream drop at transport offset 0.
  const sockets = new Set<import("node:net").Socket>()
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
    res.flushHeaders()
    setTimeout(() => res.socket?.destroy(), 30)
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function startSilentSseServer(): Promise<{ url: string; close: () => Promise<void> }> {
  // Real HTTP server that opens the SSE stream, sends the subscribe
  // comment, then goes silent (dead stream the idle watchdog must drop).
  const sockets = new Set<import("node:net").Socket>()
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
    res.write(": connected\n\n")
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test("F1 (#336): RN error sequence at DONE yields no slice from the error text and ends cleanly", async () => {
  const { streamSseText } = await import("./sse-xhr.ts")
  const drop = await startDropServer()
  try {
    const slices: string[] = []
    let thrown: Error | null = null
    const collect = (async () => {
      try {
        for await (const text of streamSseText({
          url: `${drop.url}/global/event`,
          headers: {},
          createXhr: () => new RnErrorXMLHttpRequest(),
        })) {
          slices.push(text)
        }
      } catch (err) {
        thrown = err as Error
      }
    })()
    await Promise.race([
      collect,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("transport never ended after drop")), 5000)),
    ])
    assert.equal(thrown, null, "post-headers drop must end cleanly (return, not throw)")
    assert.deepEqual(slices, [], "no slice may be yielded from RN's error-string responseText")
  } finally {
    await drop.close()
  }
})

test("F1 (#336): RN error sequence produces no liveness yield from the production generator", async () => {
  const { createClient } = await import("./sdk.ts")
  const drop = await startDropServer()
  const platformXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest
  ;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = RnErrorXMLHttpRequest
  try {
    const client = createClient({ baseUrl: drop.url, api: "v1" })
    const types: string[] = []
    let thrown: Error | null = null
    const collect = (async () => {
      try {
        for await (const event of client.global.events(new AbortController().signal)) {
          types.push(event.type)
        }
      } catch (err) {
        thrown = err as Error
      }
    })()
    await Promise.race([
      collect,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("generator never ended after drop")), 5000)),
    ])
    assert.equal(thrown, null, "post-headers drop must end the generator cleanly (return, not throw)")
    assert.deepEqual(types, [], "error text must not reach the parser as a liveness-yielding slice")
    assert.ok(!types.includes(SSE_LIVENESS_EVENT_TYPE), "no spurious liveness on a dead stream")
  } finally {
    ;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = platformXhr
    await drop.close()
  }
})

// --- #331 byte-bound over the XHR transport (reconciliation amendment) ---
//
// The parser cap and oversize sentinel ride the XHR transport: an
// under-cap event direct-applies (no sentinel, no reconnect), and a
// stream that ends mid-line reconciles via the sentinel instead of
// losing the truncated event silently. Both legs run the production
// transport, parser, and v1 generator against real HTTP servers; only
// the platform XHR primitive is supplied by the test environment.

async function startSseBodyServer(body: string): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<import("node:net").Socket>()
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
    res.end(body)
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function collectByteBoundV1Events(url: string): Promise<{ events: Array<Record<string, unknown>>; thrown: Error | null }> {
  const { createClient } = await import("./sdk.ts")
  const client = createClient({ baseUrl: url, api: "v1" })
  const events: Array<Record<string, unknown>> = []
  let thrown: Error | null = null
  const collect = (async () => {
    try {
      for await (const event of client.global.events(new AbortController().signal)) {
        events.push(event as unknown as Record<string, unknown>)
      }
    } catch (err) {
      thrown = err as Error
    }
  })()
  await Promise.race([
    collect,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("generator never ended")), 15000)),
  ])
  return { events, thrown }
}

test("A6 (#331 over XHR): under-cap 2.5 Mi-char event direct-applies capped, no sentinel", async () => {
  const bigText = "x".repeat(2_500_000)
  const payload = JSON.stringify({
    type: "message.part.updated",
    properties: {
      part: { id: "prt_big", sessionID: "ses_1", messageID: "msg_1", type: "text", text: bigText },
    },
  })
  const srv = await startSseBodyServer(`data: ${payload}\n\n`)
  try {
    const { events, thrown } = await collectByteBoundV1Events(srv.url)
    assert.equal(thrown, null, "clean stream end must return, not throw")
    const types = events.map((e) => e.type)
    assert.ok(!types.includes(SSE_OVERSIZE_DROPPED_EVENT_TYPE), `under-cap event must not sentinel, got: ${types.join(",")}`)
    const partEvent = events.find((e) => e.type === "message.part.updated")
    assert.ok(partEvent, "the under-cap event must direct-apply")
    const part = (partEvent.properties as Record<string, unknown>).part as Record<string, unknown>
    assert.ok(typeof part.text === "string" && part.text.length <= 256 * 1024, "yielded part text is capped at parse")
    assert.ok(part.truncated, "yielded part carries truncation metadata")
  } finally {
    await srv.close()
  }
})

test("A6 (#331 over XHR): transport soft limit sits above the parser cap", async () => {
  const { SSE_BUFFER_RECONNECT_LIMIT_CHARS, SSE_BUFFER_HARD_LIMIT_CHARS } = await import("./sse-xhr.ts")
  const { SSE_MAX_BUFFER_CHARS } = await import("./sse.ts")
  assert.ok(
    SSE_BUFFER_RECONNECT_LIMIT_CHARS > SSE_MAX_BUFFER_CHARS,
    "transport must not cut an under-cap event before the parser cap binds",
  )
  assert.equal(SSE_BUFFER_RECONNECT_LIMIT_CHARS, SSE_MAX_BUFFER_CHARS + 512 * 1024)
  // Hard cap: one frame-boundary search past the soft limit, no more —
  // a wider cap only grows the native buffer behind a busy JS thread.
  assert.equal(SSE_BUFFER_HARD_LIMIT_CHARS, SSE_BUFFER_RECONNECT_LIMIT_CHARS + 512 * 1024)
})

test("A6 (#331 over XHR): stream ending mid-line yields the oversize sentinel", async () => {
  // A data line truncated by the stream end (no newline): the event
  // never completes, so the generator must reconcile via the sentinel
  // rather than dropping it silently.
  const srv = await startSseBodyServer(`data: {"type":"message.part.updated","properties":{"part":{"id":"prt_cut"`)
  try {
    const { events, thrown } = await collectByteBoundV1Events(srv.url)
    assert.equal(thrown, null, "clean stream end must return, not throw")
    const types = events.map((e) => e.type)
    // The partial-line chunk legitimately yields liveness (bytes did
    // arrive); the stream-end sentinel must follow exactly once, and
    // no session event may be fabricated from the truncated line.
    assert.equal(
      types.filter((t) => t === SSE_OVERSIZE_DROPPED_EVENT_TYPE).length,
      1,
      `mid-line stream end must sentinel exactly once, got: ${types.join(",")}`,
    )
    assert.ok(
      types.every((t) => t === SSE_LIVENESS_EVENT_TYPE || t === SSE_OVERSIZE_DROPPED_EVENT_TYPE),
      `no fabricated session event from a truncated line, got: ${types.join(",")}`,
    )
  } finally {
    await srv.close()
  }
})

test("F2 (#336): idle watchdog is monotonic — a backward Date.now step does not delay dead-stream detection", async () => {
  const { streamSseText } = await import("./sse-xhr.ts")
  const silent = await startSilentSseServer()
  const realDateNow = Date.now
  try {
    const slices: string[] = []
    let thrown: Error | null = null
    const started = performance.now()
    const collect = (async () => {
      try {
        for await (const text of streamSseText({
          url: `${silent.url}/global/event`,
          headers: {},
          idleTimeoutMs: 500,
          createXhr: () => new NodeXMLHttpRequest(),
        })) {
          slices.push(text)
          // Step the wall clock back 60s once the stream is live. The
          // transport under test runs for real; only the platform
          // wall clock is stepped, as an NTP/manual adjustment would.
          Date.now = () => realDateNow() - 60_000
        }
      } catch (err) {
        thrown = err as Error
      }
    })()
    await Promise.race([
      collect,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("idle watchdog never fired after backward wall-clock step")), 4000),
      ),
    ])
    const elapsed = performance.now() - started
    assert.ok(slices.length >= 1, "subscribe comment slice proves the stream was live before the step")
    assert.equal(thrown?.message, "Event stream idle — no heartbeat received")
    assert.ok(elapsed < 3000, `idle must fire on monotonic elapsed time, took ${Math.round(elapsed)}ms`)
  } finally {
    Date.now = realDateNow
    await silent.close()
  }
})

// --- #331 §2.4 / A13: v1 pageContaining budget order (Stage 4 F1) -------
//
// The v2 client was fixed in b4870c3 so the 64 MiB cumulative scan budget
// bounds scanning *past* non-containing pages but never vetoes the
// containing page itself. The v1 cursor loop kept the old order (budget
// return before the found check), so v1 Load full could never commit for
// a target whose containing page pushes cumulative scanned bytes past
// 64 MiB — exactly the 100 MiB-part case §2.4 exists for. These legs
// drive the production v1 client (createClient api:"v1") against a real
// HTTP paging server: page 1 is 25 newer rows + x-next-cursor, page 2
// carries a 70 MiB text part.

const F1_TARGET_TIME = 1_700_000_000_000
const F1_TARGET_ID = "msg_f1_target"
const F1_PART_ID = "prt_f1_target"

function f1Row(id: string, created: number, text: string) {
  return {
    info: { id, sessionID: "ses_331", role: "assistant", time: { created } },
    parts: [{ id: `prt_${id}`, sessionID: "ses_331", messageID: id, type: "text", text }],
  }
}

function f1FirstPage() {
  return {
    rows: Array.from({ length: 25 }, (_, i) =>
      f1Row(`msg_f1_newer_${i}`, F1_TARGET_TIME + (25 - i) * 1000, `newer ${i}`),
    ),
    nextCursor: "cursor-1",
  }
}

async function startV1PagingServer(
  pages: Map<string | null, { rows: unknown[]; nextCursor: string | null }>,
): Promise<{ url: string; befores: Array<string | null>; close: () => Promise<void> }> {
  const befores: Array<string | null> = []
  const sockets = new Set<import("node:net").Socket>()
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const before = url.searchParams.get("before")
    befores.push(before)
    const page = pages.get(before)
    if (!page) {
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "no such page" }))
      return
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (page.nextCursor) headers["x-next-cursor"] = page.nextCursor
    res.writeHead(200, headers)
    res.end(JSON.stringify(page.rows))
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}`,
    befores,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test("A13 (#331 §2.4, Stage 4 F1): v1 pageContaining commits the containing page past the 64 MiB cumulative budget", async () => {
  const { createClient } = await import("./sdk.ts")
  const { planHydrate } = await import("./message-merge.ts")
  const { stubPart } = await import("./part-caps.ts")
  const hugeText = `BEGIN-${"x".repeat(70 * 1024 * 1024)}-END`
  const srv = await startV1PagingServer(
    new Map<string | null, { rows: unknown[]; nextCursor: string | null }>([
      [null, f1FirstPage()],
      [
        "cursor-1",
        {
          rows: [
            {
              info: { id: F1_TARGET_ID, sessionID: "ses_331", role: "assistant", time: { created: F1_TARGET_TIME } },
              parts: [
                { id: F1_PART_ID, sessionID: "ses_331", messageID: F1_TARGET_ID, type: "text", text: hugeText },
              ],
            },
          ],
          nextCursor: "cursor-2",
        },
      ],
    ]),
  )
  try {
    const client = createClient({ baseUrl: srv.url, api: "v1" })
    const page = await client.session.pageContaining("ses_331", F1_TARGET_ID, {
      targetTime: F1_TARGET_TIME,
      targetPartID: F1_PART_ID,
      loadedChatCount: 26,
      newerCount: 25,
    })
    assert.equal(page.found, true, "containing page past the 64 MiB budget must be found, not vetoed")
    const target = page.messages.find((m) => m.info.id === F1_TARGET_ID)
    assert.ok(target, "containing page must carry the target row")
    const part = target.parts.find((p) => p.id === F1_PART_ID)
    assert.ok(part && typeof part.text === "string", "target part must be present")
    // Retained bytes stay bounded by target-mode shaping (3 MiB head +
    // 1 MiB tail) even though the scanned page was 70 MiB.
    assert.ok(part.text.length <= 4 * 1024 * 1024 + 4096, `retained text bounded, got ${part.text.length}`)
    assert.ok(part.text.startsWith("BEGIN-"), "head window retained")
    assert.ok(part.text.endsWith("-END"), "tail window retained")
    assert.ok((part.truncated?.originalBytes ?? 0) > 64 * 1024 * 1024, "truncation meta records the 70 MiB original")

    // The page commits: planHydrate over a window whose target row is
    // stubbed replaces the stub with the shaped full part.
    const decision = planHydrate(
      {
        messages: [target.info],
        parts: { [F1_TARGET_ID]: [stubPart(part, 256)] },
        hasMore: true,
        olderCursor: "cursor-1",
        droppedParts: {},
      },
      page,
      F1_TARGET_ID,
      { touched: new Set(), removed: new Set() },
    )
    assert.equal(decision.kind, "commit", "found page must commit through planHydrate")
    if (decision.kind === "commit") {
      const committed = decision.parts[F1_TARGET_ID]?.[0]
      assert.ok(committed && typeof committed.text === "string", "committed target part present")
      assert.ok(committed.text.length > 3 * 1024 * 1024, "committed part is the shaped full part, not the stub preview")
      assert.ok(committed.text.length <= 4 * 1024 * 1024 + 4096, "committed retention stays within the shaping bound")
      assert.ok(committed.text.startsWith("BEGIN-") && committed.text.endsWith("-END"), "committed part keeps head+tail")
    }
  } finally {
    await srv.close()
  }
})

test("A13 (#331 §2.4, Stage 4 F1): v1 pageContaining budget still stops the scan past a non-containing page", async () => {
  const { createClient } = await import("./sdk.ts")
  const srv = await startV1PagingServer(
    new Map<string | null, { rows: unknown[]; nextCursor: string | null }>([
      [null, f1FirstPage()],
      [
        "cursor-1",
        {
          // Non-containing page, still newer than the target (the range
          // check alone would keep scanning), but 70 MiB pushes the
          // cumulative scan past the budget: the scan must stop here.
          rows: [f1Row("msg_f1_other", F1_TARGET_TIME + 500, "y".repeat(70 * 1024 * 1024))],
          nextCursor: "cursor-2",
        },
      ],
      [
        "cursor-2",
        {
          rows: [f1Row(F1_TARGET_ID, F1_TARGET_TIME, "small target")],
          nextCursor: null,
        },
      ],
    ]),
  )
  try {
    const client = createClient({ baseUrl: srv.url, api: "v1" })
    const page = await client.session.pageContaining("ses_331", F1_TARGET_ID, {
      targetTime: F1_TARGET_TIME,
      targetPartID: F1_PART_ID,
      loadedChatCount: 26,
      newerCount: 25,
    })
    assert.equal(page.found, false, "over-budget non-containing page must stop the scan")
    assert.deepEqual(page.messages, [])
    assert.ok(!srv.befores.includes("cursor-2"), "budget stop must not fetch the next page")
  } finally {
    await srv.close()
  }
})
