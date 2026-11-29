import test from "node:test"
import assert from "node:assert/strict"
import { measureSse, probeSpeed, PROBE_PROMPT } from "../src/probe.mjs"

/** 造一段 SSE 文本：每个 chunks 是一条 data: 行。 */
const sse = (objs) => objs.map((o) => "data: " + JSON.stringify(o)).join("\n\n") + "\n\ndata: [DONE]\n\n"

test("measureSse：用上游报的 completion_tokens 做分子，流式流动耗时做分母", () => {
  const text = sse([
    { model: "deepseek-v4-flash-1017", choices: [{ delta: { content: "小" } }] },
    { choices: [{ delta: { content: "说" } }] },
    { choices: [{ delta: { content: "。" } }] },
    { choices: [{ delta: {} }], usage: { completion_tokens: 500 } },
  ])
  // t0=0, t1=1000（首字），t2=11000 ⇒ 流动 = 10000ms；reads>=2 才算流式
  const r = measureSse(text, { t0: 0, t1: 1000, t2: 11000, reads: 4 })
  assert.equal(r.out, 500)
  assert.equal(r.flowMs, 10000)
  assert.equal(r.ttftMs, 1000)
  assert.equal(r.speed, 50)          // 500 / 10s
  assert.equal(r.basis, "stream")
  assert.equal(r.model, "deepseek-v4-flash-1017")
})

test("measureSse：上游没给 usage 时自己数内容字符折算，不把速率说高", () => {
  const text = sse([{ choices: [{ delta: { content: "一二三四五六七八九十" } }] }]) // 10 字
  const r = measureSse(text, { t0: 0, t1: 500, t2: 2500, reads: 3 }) // 流动 2000ms
  assert.equal(r.out, 5)             // 10 字 / 2（保守）
  assert.equal(r.speed, 2.5)
  assert.equal(r.basis, "stream")
})

test("measureSse：响应一次性返回（单块）时退回端到端总耗时，绝不判没有输出", () => {
  // 只有一块：t1≈t2，若非要有流动分母会≈0 ⇒ 必须用总耗时
  const text = sse([{ choices: [{ message: { content: "一二三四五六七八九十" } }] }])
  const r = measureSse(text, { t0: 1000, t1: 2000, t2: 2100, reads: 1 }) // 总耗时 1100ms
  assert.equal(r.out, 5)
  assert.equal(r.basis, "total")
  assert.ok(r.speed > 0, "必须算出速率，不能报没有输出")
})

test("measureSse：非 SSE 的普通 JSON 也能测（上游忽略 stream）", () => {
  const body = JSON.stringify({
    model: "DeepSeek-V4.1-Flash",
    choices: [{ message: { content: "这是二十个字的一段小说明文字啊啊啊啊" } }],
    usage: { completion_tokens: 800 },
  })
  const r = measureSse(body, { t0: 0, t1: null, t2: 4000 })
  assert.equal(r.out, 800)
  assert.equal(r.speed, 200)         // 800 / 4s
  assert.equal(r.basis, "total")
  assert.equal(r.model, "DeepSeek-V4.1-Flash")
})

test("measureSse：上游业务错误（HTTP200+code/desc）把原话报出来，不吞成空", () => {
  const body = JSON.stringify({ code: "100002", desc: "登录已失效，请重新登录", data: {} })
  const r = measureSse(body, { t0: 0, t1: null, t2: 100 })
  assert.equal(r.speed, 0)
  assert.match(r.error, /登录已失效/)
})

test("probeSpeed：发一次请求，读完流，量出 speed（注入 send，不碰网络）", async () => {
  const chunks = [
    "data: " + JSON.stringify({ model: "DeepSeek-V4.1-Flash", choices: [{ delta: { content: "a" } }] }) + "\n\n",
    "data: " + JSON.stringify({ choices: [{ delta: { content: "b" } }] }) + "\n\n",
    "data: " + JSON.stringify({ choices: [{ delta: {} }], usage: { completion_tokens: 300 } }) + "\n\n",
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
  let t = 0
  let calls = 0
  const now = () => { calls += 1; t += calls === 1 ? 0 : 300; return t }
  const r = await probeSpeed({ send, model: "DeepSeek-V4.1-Flash", now })
  assert.equal(r.error, undefined)
  assert.equal(r.out, 300)
  assert.ok(r.speed > 0)
  assert.equal(r.model, "DeepSeek-V4.1-Flash")
  assert.ok(sentBody.includes("1000"))
  assert.ok(PROBE_PROMPT.includes("1000"))
})

test("probeSpeed：用 buildBody 时按真实客户端 body 发（能带 stream/usage）", async () => {
  let sent = ""
  const send = async (body) => {
    sent = body
    return new Response("data: " + JSON.stringify({ choices: [{ delta: { content: "x" } }], usage: { completion_tokens: 10 } }) + "\n\ndata: [DONE]\n", { status: 200 })
  }
  await probeSpeed({
    send,
    model: "m",
    buildBody: (messages, model) => ({ model, stream: true, stream_options: { include_usage: true }, messages }),
  })
  const parsed = JSON.parse(sent)
  assert.equal(parsed.stream, true)
  assert.equal(parsed.stream_options.include_usage, true)
})

test("probeSpeed：上游 !ok ⇒ 返回带 HTTP 码的 error，不抛", async () => {
  const send = async () => new Response("boom", { status: 500 })
  const r = await probeSpeed({ send, model: "x" })
  assert.equal(r.speed, 0)
  assert.match(r.error, /HTTP 500/)
})

test("probeSpeed：502 先失败后重试成功（默认重试 5 次）", async () => {
  let n = 0
  const send = async () => {
    n += 1
    if (n <= 2) return new Response("bad gateway", { status: 502 })
    return new Response("data: " + JSON.stringify({ choices: [{ delta: { content: "x" } }], usage: { completion_tokens: 20 } }) + "\n\ndata: [DONE]\n", { status: 200 })
  }
  let t = 0
  const now = () => { t += 200; return t }
  const r = await probeSpeed({ send, model: "m", now })
  assert.equal(r.error, undefined)
  assert.equal(n, 3)                 // 2 次 502 + 第 3 次成功
  assert.ok(r.speed > 0)
})

test("probeSpeed：一直 502 ⇒ 重试 5 次后如实报错", async () => {
  let n = 0
  const send = async () => { n += 1; return new Response("bad gateway", { status: 502 }) }
  const r = await probeSpeed({ send, model: "m", retriesOn502: 5 })
  assert.equal(n, 6)                 // 首次 + 5 次重试
  assert.match(r.error, /HTTP 502（已重试 5 次）/)
})

