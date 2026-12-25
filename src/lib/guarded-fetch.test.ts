import { test } from "node:test"
import assert from "node:assert/strict"
import {
  ResponseTooLargeError,
  cappedBodyChunks,
  readFallbackText,
  readTextCapped,
  readTextPrefix,
  setGuardedFetchImpl,
  withGuardedFetch,
} from "./guarded-fetch.ts"
import { CappedParseError } from "./capped-json.ts"

// #331 byte-bound design §6 A13/A15 (unit legs): guarded reads bound every
// body; the null-body fallback trusts Content-Length <=8 MiB only.

function fakeResponse(body: string, opts: { contentLength?: number | null; streaming?: boolean; chunkSize?: number } = {}): Response {
  const bytes = new TextEncoder().encode(body)
  const headers = new Map<string, string>()
  if (opts.contentLength !== null) headers.set("content-length", String(opts.contentLength ?? bytes.byteLength))
  let cancelled = false
  const streaming = opts.streaming ?? true
  const chunkSize = opts.chunkSize ?? 1024
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    body: streaming
      ? {
          getReader: () => {
            let i = 0
            return {
              read: async () => {
                if (cancelled || i >= bytes.length) return { done: true, value: undefined }
                const value = bytes.slice(i, i + chunkSize)
                i += chunkSize
                return { done: false, value }
              },
              cancel: async () => {
                cancelled = true
              },
              releaseLock: () => {},
            }
          },
          cancel: async () => {
            cancelled = true
          },
        }
      : null,
    text: async () => body,
  } as unknown as Response
}

test("readTextCapped returns small bodies whole", async () => {
  assert.equal(await readTextCapped(fakeResponse('{"ok":true}')), '{"ok":true}')
})

test("readTextCapped aborts past the byte cap mid-stream", async () => {
  await assert.rejects(readTextCapped(fakeResponse("x".repeat(5000), { contentLength: null }), 1000), ResponseTooLargeError)
})

test("readTextCapped pre-read guard rejects on Content-Length before reading", async () => {
  await assert.rejects(readTextCapped(fakeResponse("small", { contentLength: 99 * 1024 * 1024 })), ResponseTooLargeError)
})

test("A15 fallback: no reader + Content-Length <=8 MiB reads via text()", async () => {
  const body = "y".repeat(1000)
  assert.equal(await readTextCapped(fakeResponse(body, { streaming: false })), body)
  assert.equal(await readFallbackText(fakeResponse(body, { streaming: false })), body)
})

test("A15 fallback: no reader + absent or >8 MiB Content-Length errors, no commit", async () => {
  await assert.rejects(readTextCapped(fakeResponse("z", { streaming: false, contentLength: null })), ResponseTooLargeError)
  await assert.rejects(readFallbackText(fakeResponse("z", { streaming: false, contentLength: 9 * 1024 * 1024 })), ResponseTooLargeError)
  await assert.rejects(readFallbackText(fakeResponse("z", { streaming: false, contentLength: null })), ResponseTooLargeError)
})

test("readTextPrefix bounds error bodies to 64 KiB", async () => {
  const prefix = await readTextPrefix(fakeResponse("e".repeat(200 * 1024), { contentLength: null }))
  assert.equal(prefix.length, 64 * 1024)
})

test("readTextPrefix without reader and unknown length returns empty (generic error)", async () => {
  assert.equal(await readTextPrefix(fakeResponse("secret detail", { streaming: false, contentLength: null })), "")
})

test("cappedBodyChunks streams reader chunks; fallback yields text once", async () => {
  const collect = async (gen: AsyncGenerator<Uint8Array>) => {
    const parts: Uint8Array[] = []
    for await (const c of gen) parts.push(c)
    return new TextDecoder().decode(Buffer.concat(parts))
  }
  assert.equal(await collect(cappedBodyChunks(fakeResponse("streamed body"))), "streamed body")
  assert.equal(await collect(cappedBodyChunks(fakeResponse("fallback body", { streaming: false }))), "fallback body")
  await assert.rejects(collect(cappedBodyChunks(fakeResponse("x", { streaming: false, contentLength: null }))), ResponseTooLargeError)
})

test("withGuardedFetch timer spans body consumption (slow body times out)", async () => {
  setGuardedFetchImpl(async () => fakeResponse("slow"))
  await assert.rejects(
    withGuardedFetch("http://x/", {}, 30, async (res) => {
      await new Promise((r) => setTimeout(r, 200))
      return res.status
    }),
    /Request timed out after 30ms/,
  )
  const ok = await withGuardedFetch("http://x/", {}, 1000, async (res) => res.status)
  assert.equal(ok, 200)
})

test("withGuardedFetch retries a GET on transport chunk loss (malformed parse)", async () => {
  let dials = 0
  setGuardedFetchImpl(async () => {
    dials++
    return fakeResponse("body")
  })
  let consumes = 0
  const ok = await withGuardedFetch("http://x/", {}, 1000, async (res) => {
    consumes++
    if (consumes === 1) throw new CappedParseError("malformed", "unexpected end of input")
    return res.status
  })
  assert.equal(ok, 200)
  assert.equal(dials, 2)
  assert.equal(consumes, 2)
})

test("withGuardedFetch does not retry deterministic parse trips or non-GETs", async () => {
  let dials = 0
  setGuardedFetchImpl(async () => {
    dials++
    return fakeResponse("body")
  })
  await assert.rejects(
    withGuardedFetch("http://x/", {}, 1000, async () => {
      throw new CappedParseError("node-budget", "node budget exceeded")
    }),
    CappedParseError,
  )
  assert.equal(dials, 1)
  await assert.rejects(
    withGuardedFetch("http://x/", { method: "POST" }, 1000, async () => {
      throw new CappedParseError("malformed", "unexpected end of input")
    }),
    CappedParseError,
  )
  assert.equal(dials, 2)
  // A malformed body that stays malformed fails after 3 retries
  // (4 attempts total), then propagates.
  await assert.rejects(
    withGuardedFetch("http://x/", {}, 1000, async () => {
      throw new CappedParseError("malformed", "invalid escape")
    }),
    CappedParseError,
  )
  assert.equal(dials, 6)
})
