import assert from "node:assert/strict"
import test from "node:test"
import { observeServedAndUsage } from "../src/hooks/loader.mjs"

test("usage observation follows a paused and resumed consumer", async () => {
  let pulls = 0, cancelled
  const reports = []
  const encoder = new TextEncoder()
  const response = new Response(new ReadableStream({
    pull(controller) {
      pulls++
      controller.enqueue(encoder.encode('data: {"model":"served","choices":[]}\n\n'))
    },
    cancel(reason) { cancelled = reason },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  const observed = observeServedAndUsage(response, value => reports.push(value))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pulls, 0)
  const reader = observed.body.getReader()
  await reader.read()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pulls, 1)
  await reader.read()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pulls, 2)
  await reader.cancel("client disconnected")
  assert.equal(cancelled, "client disconnected")
  assert.equal(response.body.locked, false)
  assert.deepEqual(reports, [{ served: "served", pointsConsumed: 0 }])
})

test("observation preserves response bytes and records final usage exactly once", async () => {
  const text = 'data: {"model":"served","choices":[{"delta":{"content":"中文🙂"}}]}\n\ndata: {"usage":{"points_consumed":17}}\n\ndata: [DONE]\n\n'
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  const reports = []
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(offset, ++offset))
    },
  }), { status: 200, statusText: "OK", headers: { "content-type": "text/event-stream", "x-request-id": "compat-test" } })
  const observed = observeServedAndUsage(response, value => reports.push(value))
  assert.equal(observed.status, 200)
  assert.equal(observed.statusText, "OK")
  assert.equal(observed.headers.get("x-request-id"), "compat-test")
  assert.equal(await observed.text(), text)
  assert.equal(response.body.locked, false)
  assert.deepEqual(reports, [{ served: "served", pointsConsumed: 17 }])
})

test("upstream failure propagates and releases the reader", async () => {
  const source = new ReadableStream({ pull() { throw new Error("upstream failed") } })
  const reports = []
  const observed = observeServedAndUsage(new Response(source), value => reports.push(value))
  await assert.rejects(observed.text(), /upstream failed/)
  assert.equal(source.locked, false)
  assert.equal(reports.length, 1)
})

test("cancelling a pending read closes upstream and settles the consumer", async () => {
  let entered, cancelled
  const reading = new Promise(resolve => { entered = resolve })
  const source = new ReadableStream({
    pull() { entered(); return new Promise(() => {}) },
    cancel(reason) { cancelled = reason },
  }, { highWaterMark: 0 })
  const reports = []
  const observed = observeServedAndUsage(new Response(source), value => reports.push(value))
  const reader = observed.body.getReader()
  const pending = reader.read()
  await reading
  await reader.cancel("client disconnected")
  assert.deepEqual(await pending, { done: true, value: undefined })
  assert.equal(cancelled, "client disconnected")
  assert.equal(source.locked, false)
  assert.equal(reports.length, 1)
})

test("a rejected usage report does not interrupt the response", async () => {
  const text = 'data: {"model":"served"}\n\ndata: [DONE]\n\n'
  const observed = observeServedAndUsage(new Response(text), async () => { throw new Error("cannot save usage") })
  assert.equal(await observed.text(), text)
})
