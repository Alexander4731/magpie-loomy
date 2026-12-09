import assert from "node:assert/strict"
import test from "node:test"
import { observeServedAndUsage } from "../src/hooks/loader.mjs"

test("usage observation follows the consumer without draining a slow response", async () => {
  let pulls = 0, cancelled = false
  const reports = []
  const encoder = new TextEncoder()
  const response = new Response(new ReadableStream({
    pull(controller) {
      pulls++
      controller.enqueue(encoder.encode('data: {"model":"served","choices":[]}\n\n'))
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  const observed = observeServedAndUsage(response, value => reports.push(value))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pulls, 0)
  const reader = observed.body.getReader()
  await reader.read()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pulls, 1)
  await reader.cancel()
  assert.equal(cancelled, true)
  assert.deepEqual(reports, [{ served: "served", pointsConsumed: 0 }])
})

test("observation preserves response bytes and records final usage exactly once", async () => {
  const text = 'data: {"model":"served"}\n\ndata: {"usage":{"points_consumed":17}}\n\ndata: [DONE]\n\n'
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  const reports = []
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(offset, ++offset))
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const observed = observeServedAndUsage(response, value => reports.push(value))
  assert.equal(await observed.text(), text)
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
