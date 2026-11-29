// probe.mjs 主动速率测试 —— 面板「测试速率」按钮的唯一实现。
//
// # 和「刷新速率」有什么不同
//
//	刷新速率  读 magpie 自己记的历史（usage/requests）→ **零上游请求**
//	测试速率  真的向 loomy 上游发一次对话 → **打真上游、扣真积分**
//
// 两者不能合并：刷新是「回头算」，测试是「现在就量」。用户点名要后者，
// 并且点名了流程：**发一段「生成 2K 字小说」的 prompt**，再从**响应体自己**量出速率。
//
// # 为什么速率不从 usage/requests 读
//
// 刚发的这一条请求，magpie 的账本要过一会儿（乃至跨一次写盘）才出现，
// 且 7d 翻页上限会把它淹没。速率是**这次响应自身**的事实：
//
//	单次速率 = 输出 token / (首个 token 之后的时间)
//
// 与 `src/speed.mjs` 的口径**完全一致**（out / flow_ms），只是分子分母来自
// 我们自己这次流的计时，不是账本。所以两条路算出来的数是可比的。
//
// # 三个计时点
//
//	t0  发请求
//	t1  首个非空 delta（≈ TTFT，不含）
//	t2  流结束
//
//	flow_ms = t2 - t1      ← 分母，与 magpie 的 `flow_ms` 同义
//	ttft_ms = t1 - t0      ← 只记下来给用户看，**不进**速率
//
// # 只认「真实输出 token」
//
// 上游的 SSE 每块可能给 `usage.completion_tokens`（流末尾才有），也可能不给。
// 优先用上游给的数字；没给就按块数累加 `content` 的字符数折成 token（保守 ÷2）。
// **不能把 `reasoning_content` 也算进去**：推理 token 不计费口径不同，会把速率吹高。

/** 测试用的提示词：用户拍板的流程 —— 生成 1K 字的小说。 */
export const PROBE_PROMPT = [
  "请直接写一篇完整的短篇小说，正文 1000–1300 个汉字，必须把故事写完，不要中途停止。",
  "要求：有明确的人物、场景与转折；段落自然；除标题外不要任何说明、解释或工具调用，直接开始正文。",
].join("\n")

/** 目标字数（只写进 prompt，不校验输出——上游可能多写或略少）。 */
export const PROBE_TARGET_CHARS = 1000

/** 单次测试的超时（毫秒）。1K 字的小说在慢号上也可能要一两分钟。 */
export const PROBE_TIMEOUT_MS = 180_000

/**
 * 一次测试的结果形状。
 *
 * @typedef {object} ProbeResult
 * @property {number} speed         tok/s（out / flow_ms * 1000）
 * @property {number} out           输出 token
 * @property {number} flowMs        首字之后的流动耗时
 * @property {number} ttftMs        首字耗时
 * @property {number} totalMs       全程耗时
 * @property {string} model         实际服务的模型（响应体里读到的，可能和请求不同）
 * @property {string} [error]       失败原因（有它就没有 speed）
 */

/** 单行速率的物理上限（tok/s）：真实解码峰值 300–500，1000 已是保守上限。 */
const MAX_SPEED = 1000

/**
 * 从一段响应体里量速率。**纯函数**，测试直接喂字符串。
 *
 * # 速率是「自己算」的，不依赖上游报 token
 *
 *	token：优先用上游 usage.completion_tokens；没有就自己数 content / reasoning_content
 *	       的字符数 ÷ 2（保守）。**绝不因为上游没给 usage 就说「测不出来」**。
 *	时间：自己掐表。能分开「首字 / 读完」就用流动耗时（更接近解码吞吐），
 *	       否则退回**端到端总耗时**（上游一次性返回时也只能这么算）。
 *
 * 之前「响应里没有可计量的输出」的根因就是把「首字之后的时间」当唯一分母：
 * 上游把整段响应一次吐完时，首字≈读完 ⇒ 分母≈0 ⇒ 判成没有输出。这是**测法**的错，
 * 不是号的错。现在只要拿到正文就一定能算出一个（更保守的）速率。
 *
 * @param {string} text  完整响应体（SSE 或普通 JSON）
 * @param {{t0:number, t1:number|null, t2:number, reads?:number}} clock 计时点
 * @returns {ProbeResult}
 */
export function measureSse(text, clock) {
  const { t0, t2 } = clock
  const t1 = clock.t1 ?? null
  const raw = String(text ?? "")
  let out = Number.NaN
  let model = ""
  let chars = 0
  let sawText = false
  let upstreamError = ""

  /** 取一个 chunk 里的正文与 usage（SSE 的 delta 与普通 JSON 的 message 都认）。 */
  const eat = (chunk) => {
    if (!chunk || typeof chunk !== "object") return
    if (typeof chunk.model === "string" && chunk.model) model = chunk.model
    const completion = Number(chunk?.usage?.completion_tokens)
    if (Number.isFinite(completion) && completion > 0) out = completion
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    const d = choice?.delta ?? choice?.message
    for (const key of ["content", "reasoning_content"]) {
      const piece = d?.[key]
      if (typeof piece === "string" && piece.length > 0) {
        sawText = true
        chars += piece.length
      }
    }
  }

  // ① 先按 SSE 逐行解（正常流式）
  let sawSse = false
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    sawSse = true
    try {
      eat(JSON.parse(payload))
    } catch {
      // 半截/无关片段：跳过
    }
  }

  // ② 不是 SSE 就按整段 JSON 解（上游忽略了 stream，一次性返回）
  if (!sawSse) {
    try {
      const obj = JSON.parse(raw)
      // 上游业务错误（HTTP 200 + code/desc）：把原话报出来，别吞成「没有输出」
      if (obj && (obj.code || obj.error) && !obj.choices) {
        upstreamError = String(obj.desc || obj.error?.message || obj.error || "").slice(0, 160)
      } else {
        eat(obj)
      }
    } catch {
      // 不是 JSON —— 交给下面判空
    }
  }

  // token：上游没报就自己数（中文 ≈ 0.5~0.7 token/字，取 0.5 是保守下限）
  if (!Number.isFinite(out) || out <= 0) out = sawText ? Math.max(1, Math.round(chars / 2)) : 0

  const totalMs = Math.max(0, t2 - t0)
  const ttftMs = t1 !== null ? Math.max(0, t1 - t0) : 0

  if (out <= 0) {
    return {
      speed: 0, out: 0, flowMs: 0, ttftMs, totalMs, model, basis: "none",
      error: upstreamError ? `上游返回：${upstreamError}` : "响应里没有正文（空回复或纯错误）",
    }
  }

  // 分母：优先「首字之后」的流动耗时；但只有**多块到齐**才算流式，
  // 一次读完（reads<2 或 间隔过小）时用端到端总耗时，避免分母≈0 把速率吹爆。
  let flowMs = totalMs
  let basis = "total"
  if (t1 !== null && t2 > t1) {
    const f = t2 - t1
    const streamed = (Number(clock.reads) || 0) >= 2 && f >= 100
    const cand = f > 0 ? out / (f / 1000) : Infinity
    if (streamed && cand > 0 && cand <= MAX_SPEED) {
      flowMs = f
      basis = "stream"
    }
  }
  if (flowMs <= 0) {
    return { speed: 0, out, flowMs: 0, ttftMs, totalMs, model, basis: "none", error: "计时异常（总耗时为 0）" }
  }

  let speed = Math.round((out / (flowMs / 1000)) * 10) / 10
  // 兜底：连端到端都算出「物理上不可能」的速率，说明 out 估高了 —— 压到上限
  if (!Number.isFinite(speed) || speed <= 0) speed = 0
  if (speed > MAX_SPEED) speed = MAX_SPEED

  return { speed, out, flowMs, ttftMs, totalMs, model, basis }
}

/**
 * 发一次真实请求并量速率。
 *
 * 上游细节（URL / 头 / body）由调用方通过 `send` 注入 —— 本模块不认识 loomy，
 * 测试里可以直接塞一个假的 `send`，`network-guard` 也就不会被绕开。
 *
 * @param {object} opts
 * @param {(body: string, signal: AbortSignal) => Promise<Response>} opts.send
 * @param {(messages: any[], model: string) => any} [opts.buildBody] 用真实客户端 body（流式 + usage）
 * @param {string} [opts.model]  请求的模型名
 * @param {string} [opts.prompt] 默认 {@link PROBE_PROMPT}
 * @param {number} [opts.timeoutMs]
 * @param {() => number} [opts.now]
 * @returns {Promise<ProbeResult>}
 */
export async function probeSpeed(opts) {
  const now = typeof opts.now === "function" ? opts.now : Date.now
  const prompt = String(opts.prompt ?? PROBE_PROMPT)
  const model = String(opts.model ?? "")
  const messages = [{ role: "user", content: prompt }]
  // 优先用调用方给的真实客户端 body（含 stream 与 stream_options.include_usage），
  // 这样上游才会**真的按流式返回**、并在末尾带 usage —— 与真实对话一模一样的请求。
  const body =
    typeof opts.buildBody === "function"
      ? JSON.stringify(opts.buildBody(messages, model))
      : JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, max_tokens: 4096, messages })

  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PROBE_TIMEOUT_MS
  // 502 重试：上游抖动时 502 很常见，重试 5 次（用户拍板）。只在 502 上重试，
  // 其它状态码（401/402/406…）重试也没用，直接如实返回。
  const retries = Number.isFinite(opts.retriesOn502) ? Math.max(0, Number(opts.retriesOn502)) : 5
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const t0 = now()
    const signal = AbortSignal.timeout(timeoutMs)
    /** @type {Response} */
    let resp
    try {
      resp = await opts.send(body, signal)
    } catch (e) {
      if (attempt < retries) { await sleep(600 * (attempt + 1)); continue }
      return { speed: 0, out: 0, flowMs: 0, ttftMs: 0, totalMs: now() - t0, model: "", error: String(e?.message ?? e).slice(0, 200) }
    }
    // 502：上游临时故障，重试（第 6 次仍 502 才如实报错）
    if (resp?.status === 502) {
      if (attempt < retries) { await sleep(600 * (attempt + 1)); continue }
      const brief = typeof resp?.text === "function" ? (await resp.text().catch(() => "")) : ""
      return {
        speed: 0, out: 0, flowMs: 0, ttftMs: 0, totalMs: now() - t0, model: "",
        error: `HTTP 502（已重试 ${retries} 次）${String(brief).replace(/\s+/g, " ").trim().slice(0, 120)}`.trim(),
      }
    }
    if (!resp?.ok) {
      const brief = typeof resp?.text === "function" ? (await resp.text().catch(() => "")) : ""
      return {
        speed: 0, out: 0, flowMs: 0, ttftMs: 0, totalMs: now() - t0, model: "",
        error: `HTTP ${resp?.status ?? "?"} ${String(brief).replace(/\s+/g, " ").trim().slice(0, 160)}`.trim(),
      }
    }

    // 逐块读，自己掐两个点：t1=第一段**正文**到达，t2=读完。
    // 但上游可能一次把整段吐完（非流式 / 被缓冲），那样 t1≈t2 —— 交给 measureSse 用总耗时兜底。
    let t1 = null
    let reads = 0
    const parts = []
    try {
      const reader = resp.body?.getReader?.()
      if (reader) {
        const decoder = new TextDecoder()
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          const piece = decoder.decode(value, { stream: true })
          if (!piece) continue
          reads += 1
          // content 或 reasoning_content 任一先到都算「开始出字」
          if (t1 === null && /"(content|reasoning_content)"\s*:\s*"[^"]/.test(piece)) t1 = now()
          parts.push(piece)
        }
        parts.push(decoder.decode())
      } else {
        reads = 1
        parts.push(await resp.text())
        t1 = now()
      }
    } catch (e) {
      // 读流中断：也重试（半截响应没有意义）
      if (attempt < retries) { await sleep(600 * (attempt + 1)); continue }
      return {
        speed: 0, out: 0, flowMs: 0, ttftMs: 0, totalMs: now() - t0, model: "",
        error: `读流中断：${String(e?.message ?? e).slice(0, 160)}`,
      }
    }
    const t2 = now()
    return measureSse(parts.join(""), { t0, t1, t2, reads })
  }
  // 理论到不了这里（循环内必 return），留一个安全兜底
  return { speed: 0, out: 0, flowMs: 0, ttftMs: 0, totalMs: 0, model: "", error: "未取得响应" }
}
