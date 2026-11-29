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

/** 测试用的提示词：用户拍板的流程 —— 生成 2K 字的小说。 */
export const PROBE_PROMPT = [
  "请写一篇完整的短篇小说，正文不少于 2000 个汉字。",
  "要求：有明确的人物、场景与转折；段落自然；不要标题以外的说明文字，直接开始正文。",
].join("\n")

/** 目标字数（只写进 prompt，不校验输出——上游可能多写或略少）。 */
export const PROBE_TARGET_CHARS = 2000

/** 单次测试的超时（毫秒）。2K 字的小说在慢号上可能要 3 分钟。 */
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

/**
 * 从一段 SSE 文本里量速率。**纯函数**，测试直接喂字符串。
 *
 * @param {string} text  完整响应体（SSE 或普通 JSON）
 * @param {{t0:number, t1:number|null, t2:number}} clock  三个计时点
 * @returns {ProbeResult}
 */
export function measureSse(text, clock) {
  const { t0, t1, t2 } = clock
  let out = Number.NaN
  let model = ""
  let chars = 0
  let sawDelta = false
  let lastNonEmptyAt = t1 ?? null

  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    /** @type {any} */
    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      continue
    }
    if (typeof chunk?.model === "string" && chunk.model) model = chunk.model
    // 上游有时只在最后一块给 usage
    const completion = Number(chunk?.usage?.completion_tokens)
    if (Number.isFinite(completion) && completion > 0) out = completion
    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined
    const piece = choice?.delta?.content
    if (typeof piece === "string" && piece.length > 0) {
      sawDelta = true
      chars += piece.length
    }
  }

  // 上游没报 token 时按字符估：中文 1 字 ≈ 0.5~0.7 token，取 0.5 是**保守**下限，
  // 宁可把速率说低，也不把号说快（速率高的号会被优先派活，错了要付真实代价）。
  if (!Number.isFinite(out) || out <= 0) out = sawDelta ? Math.round(chars / 2) : 0

  const flowMs = lastNonEmptyAt !== null && t2 > lastNonEmptyAt ? t2 - lastNonEmptyAt : 0
  const ttftMs = t1 !== null ? t1 - t0 : 0
  if (out <= 0 || flowMs <= 0) {
    return { speed: 0, out, flowMs, ttftMs, totalMs: t2 - t0, model, error: "响应里没有可计量的输出" }
  }
  return {
    speed: Math.round((out / (flowMs / 1000)) * 10) / 10,
    out,
    flowMs,
    ttftMs,
    totalMs: t2 - t0,
    model,
  }
}

/**
 * 发一次真实请求并量速率。
 *
 * 上游细节（URL / 头 / body）由调用方通过 `send` 注入 —— 本模块不认识 loomy，
 * 测试里可以直接塞一个假的 `send`，`network-guard` 也就不会被绕开。
 *
 * @param {object} opts
 * @param {(body: string, signal: AbortSignal) => Promise<Response>} opts.send
 * @param {string} [opts.model]  请求的模型名
 * @param {string} [opts.prompt] 默认 {@link PROBE_PROMPT}
 * @param {number} [opts.timeoutMs]
 * @param {() => number} [opts.now]
 * @returns {Promise<ProbeResult>}
 */
export async function probeSpeed(opts) {
  const now = typeof opts.now === "function" ? opts.now : Date.now
  const prompt = String(opts.prompt ?? PROBE_PROMPT)
  const body = JSON.stringify({
    model: String(opts.model ?? ""),
    stream: true,
    max_tokens: 4096,
    messages: [{ role: "user", content: prompt }],
  })

  const t0 = now()
  const signal = AbortSignal.timeout(Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PROBE_TIMEOUT_MS)
  /** @type {Response} */
  let resp
  try {
    resp = await opts.send(body, signal)
  } catch (e) {
    return { speed: 0, out: 0, flowMs: 0, ttftMs: 0, totalMs: now() - t0, model: "", error: String(e?.message ?? e).slice(0, 200) }
  }
  if (!resp?.ok) {
    const brief = typeof resp?.text === "function" ? (await resp.text().catch(() => "")) : ""
    return {
      speed: 0, out: 0, flowMs: 0, ttftMs: 0, totalMs: now() - t0, model: "",
      error: `HTTP ${resp?.status ?? "?"} ${String(brief).replace(/\s+/g, " ").trim().slice(0, 160)}`.trim(),
    }
  }

  // 逐块读，第一块非空 delta 记 t1；读完记 t2 —— 这样 flow_ms 才是真实的解码耗时，
  // 而不是「整段响应回来之后再算」。
  let t1 = null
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
        if (t1 === null && /"content"\s*:\s*"[^"]/.test(piece)) t1 = now()
        parts.push(piece)
      }
      parts.push(decoder.decode())
    } else {
      parts.push(await resp.text())
      t1 = now()
    }
  } catch (e) {
    return {
      speed: 0, out: 0, flowMs: 0, ttftMs: 0, totalMs: now() - t0, model: "",
      error: `读流中断：${String(e?.message ?? e).slice(0, 160)}`,
    }
  }
  const t2 = now()
  return measureSse(parts.join(""), { t0, t1, t2 })
}
