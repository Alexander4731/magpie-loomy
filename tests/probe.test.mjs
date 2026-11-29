import test from "node:test"
import assert from "node:assert/strict"
import { measureSse, probeSpeed, PROBE_PROMPT } from "../src/probe.mjs"

/** 造一段 SSE 文本：每个 chunks 是一条 data: 行。 */
const sse = (objs) => objs.map((o) => "data: " + JSON.stringify(o)).join("\n\n") + "\n\ndata: [DONE]\n\n"

test("measureSse：用上游报的 completion_tokens 做分子，flow_ms 做分母", () => {
  const text = sse([
    { model: "deepseek-v4-flash-1017", choices: [{ delta: { content: "小" } }] },
    { choices: [{ delta: { content: "说" } }] },
    { choices: [{ delta: { content: "。" } }] },
    { choices: [{ delta: {} }], usage: { completion_tokens: 500 } },
  ])
  // t0=0, t1=1000（首字），t2=11000 ⇒ flow = 10000ms
  const r = measureSse(text, { t0: 0, t1: 1000, t2: 11000 })
  assert.equal(r.out, 500)
  assert.equal(r.flowMs, 10000)
  assert.equal(r.ttftMs, 1000)
  assert.equal(r.speed, 50)          // 500 / 10s
  assert.equal(r.model, "deepseek-v4-flash-1017")
})

test("measureSse：上游没给 usage 时按字符数保守折算，不把速率说高", () => {
  const text = sse([
    { choices: [{ delta: { content: "一二三四五六七八九十" } }] }, // 10 字
  ])
  const r = measureSse(text, { t0: 0, t1: 500, t2: 2500 }) // flow = 2000ms
  assert.equal(r.out, 5)             // 10 字 / 2（保守）
  assert.equal(r.speed, 2.5)         // 5 / 2s
})

test("measureSse：没有可计量的输出 ⇒ speed=0 且带 error，绝不编一个数", () => {
  const r = measureSse("data: [DONE]\n", { t0: 0, t1: null, t2: 100 })
  assert.equal(r.speed, 0)
  assert.ok(r.error)
})

test("probeSpeed：发一次请求，读完流，量出 speed（注入 send，不碰网络）", async () => {
  const chunks = [
    "data: " + JSON.stringify({ model: "DeepSeek-V4.1-Flash", choices: [{ delta: { content: "a" } }] }) + "\n\n",
    "data: " + JSON.stringify({ choices: [{ delta: { content: "b" } }], usage: { completion_tokens: 300 } }) + "\n\n",
    "data: [DONE]\n\n",
  ]
  let sentBody = ""
  const send = async (body) => {
    sentBody = body
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        for (const c of chunks) controller.enqueue(enc.encode(c))
        controller.close()
      },
    })
    return new Response(stream, { status: 200 })
  }
  // 让每次 now() 推进 200ms，制造一个确定的 flow 区间
  let t = 0
  let calls = 0
  const now = () => { calls += 1; t += calls === 1 ? 0 : 200; return t }
  const r = await probeSpeed({ send, model: "DeepSeek-V4.1-Flash", now })
  assert.equal(r.error, undefined)
  assert.ok(r.out > 0)
  assert.ok(r.speed > 0)
  assert.equal(r.model, "DeepSeek-V4.1-Flash")
  // body 里必须是「写 2K 字小说」那条 prompt，而不是随便一句话
  assert.ok(sentBody.includes("2000"))
  assert.ok(PROBE_PROMPT.includes("2000"))
})

test("probeSpeed：上游 !ok ⇒ 返回带 HTTP 码的 error，不抛", async () => {
  const send = async () => new Response("boom", { status: 500 })
  const r = await probeSpeed({ send, model: "x" })
  assert.equal(r.speed, 0)
  assert.match(r.error, /HTTP 500/)
})
