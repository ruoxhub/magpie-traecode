// OpenAI 请求 → Trae llm_utils_chat 请求体，对齐 llm-api 的
// internal/relay/channel/trae/payload.go。
//
// 上游 llm_utils_chat 的信封与 OpenAI 几乎同构：messages 是同一份、tools 是
// OpenAI 形状，只有四处差异，且每一处都**是拒绝而不是忽略**（2026-11-10 真机实测）：
//
//	① messages[].content 必须是 [{type:"text",text:...}]，字符串被拒；
//	② tools[].function.parameters 必须是 JSON **字符串**，传对象报
//	   4001 "cannot unmarshal object ... of type string"；
//	③ assistant 的 tool_calls[].function 要改名 function_call（缺 name 的调用
//	   剔除），否则报 2001 "ToolCall ... required field Name is not set"；
//	④ developer 角色上游不认，降成 system。
//
// 上游恒回 SSE，stream 字段被忽略；显式置 true 让请求头的 Accept 与之一致。

import { CHAT_FUNCTION, DEFAULT_MODEL } from "./sites.mjs"
import { isMoonshotModel, moonshotSchema } from "./moonshot.mjs"

// prepareBody 就地改写一份 OpenAI chat/completions 请求体并返回。
//
// 传进来的对象不会被改动：调用方手里那份还要用来判断客户端要不要流式。
// entry 是模型表里这个模型的条目（可缺）：企业内置模型要额外报 config_source /
// is_custom_model / provider，否则上游会在自己的预设里找这个 config，对每个
// function 回 4001（plugins#1258）。
export function prepareBody(src, entry = null) {
  if (!src || typeof src !== "object") return src
  const obj = structuredClone(src)

  obj.stream = true
  obj.function = CHAT_FUNCTION
  // 上游不走 StreamOptions（Go 侧 ConvertOpenAIRequest 直接置 nil）：客户端要的
  // usage 由本插件在收尾片上自己补，不把请求头送给上游去认一个它不认的字段
  delete obj.stream_options

  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : DEFAULT_MODEL
  // config_name 与 model 都要写：前者选模型配置，后者是回显名
  obj.config_name = model
  obj.model = model
  applyEnterprise(obj, entry)

  normalizeToolChoice(obj)
  normalizeTools(obj, {
    moonshot: isMoonshotModel(entry?.id, entry?.name, entry?.modelName, entry?.provider, model),
  })
  if (Array.isArray(obj.messages)) {
    normalizeMessages(obj.messages, {
      sees: entry?.images === true,
      native: Array.isArray(obj.tools) && obj.tools.length > 0 && obj.tool_choice !== "none",
    })
  }
  return obj
}

// applyEnterprise 给企业内置模型补上「这个 config 从哪来」的字段。
//
// Trae CN 3.4.20 自己的 llm_utils_chat 请求带 config_name / model_name /
// config_source / is_custom_model / provider。不带这几个，Trae 会在自己的预设里
// 找 config，对每个 function 回 4001「参数无效」（plugins#1258，
// console.enterprise.trae.cn 上的企业席位）。model_name 与 provider 在条目的
// model_detail_list 里（Trae 的 CloudModelDetailInfo 带 provider），不在 config 上。
function applyEnterprise(obj, entry) {
  if (!entry?.enterprise) return
  obj.config_source = 2
  obj.is_custom_model = true
  const detail = (Array.isArray(entry.details) ? entry.details : []).find((d) => d?.model_name) ?? null
  if (!obj.model_name) {
    const name = detail?.model_name ?? entry.modelName
    if (name) obj.model_name = String(name)
  }
  const provider = entry.provider || detail?.provider
  if (provider) obj.provider = String(provider)
}

// partText 把一条消息的 content 读成纯文本。模型不收图时，图片在正文里写成占位。
function partText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : String(content)
  return content
    .map((p) => {
      if (typeof p === "string") return p
      if (p?.type === "text" || p?.type === "input_text") return p.text ?? ""
      if (p?.type === "image_url" || p?.type === "input_image") return "[an image, which this model can't see]"
      return p?.text ?? ""
    })
    .filter(Boolean)
    .join("\n")
}

function imageOf(p) {
  if (p?.type !== "image_url" && p?.type !== "input_image") return null
  const url = typeof p.image_url === "string" ? p.image_url : (p.image_url?.url ?? p.url)
  return typeof url === "string" && url ? { type: "image_url", image_url: { url } } : null
}

function partsOf(content, sees) {
  if (!sees || !Array.isArray(content)) return { text: partText(content), images: [] }
  const images = content.map(imageOf).filter(Boolean)
  return { text: partText(content.filter((p) => !imageOf(p))), images }
}

// normalizeMessages 就地改写 messages，对齐上一版插件实测的 Trae 历史消息规则：
//   - content 数组化；developer 降成 system；
//   - 有 tools 时历史调用走原生 function_call，没有 tools 时写成 <tool_call> 文本；
//   - 缺 name 的调用连同它的 tool 结果一起丢掉；孤立 tool 结果改成 user 文本；
//   - 空 tool 结果补占位（上游 4027）；
//   - 同角色连续消息合并（Trae 不收连续两条同角色，tool 结果除外）；
//   - 模型不收图时图片改成文字占位，收图时把工具结果里的图挪到结果串之后。
export function normalizeMessages(messages, { sees = false, native = true } = {}) {
  if (!Array.isArray(messages)) return
  const OPEN = "<tool_call>"
  const CLOSE = "</tool_call>"
  const names = new Map()
  const dropped = new Set()
  const out = []
  const pending = []
  const flushImages = () => {
    if (pending.length) out.push({ role: "user", images: pending.splice(0) })
  }
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const role = m.role === "developer" ? "system" : m.role
    const { text, images } = partsOf(m.content, sees)
    if (!native && role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.map((c) => {
        const name = String(c.function?.name ?? c.name ?? "").trim()
        names.set(String(c.id ?? ""), name)
        let args = c.function?.arguments ?? c.arguments ?? "{}"
        try {
          args = JSON.parse(args)
        } catch {}
        return OPEN + JSON.stringify({ name, arguments: args }) + CLOSE
      })
      out.push({ role: "assistant", text: [text, ...calls].filter(Boolean).join("\n") })
      continue
    }
    if (role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = []
      for (const c of m.tool_calls) {
        const name = String(c.function?.name ?? c.function_call?.name ?? c.name ?? "").trim()
        if (!name) {
          if (c.id != null) dropped.add(String(c.id))
          continue
        }
        names.set(String(c.id ?? ""), name)
        let args = c.function?.arguments ?? c.function_call?.arguments ?? c.arguments ?? "{}"
        if (typeof args !== "string") {
          try {
            args = JSON.stringify(args)
          } catch {
            args = "{}"
          }
        }
        calls.push({ id: String(c.id ?? "call_" + (names.size + 1)), type: "function", function_call: { name, arguments: args } })
      }
      if (calls.length) out.push({ role: "assistant", text, images, calls })
      else if (text || images.length) out.push({ role: "assistant", text, images })
      continue
    }
    if (role === "assistant") {
      flushImages()
      out.push({ role: "assistant", text, images })
    } else if (role === "tool") {
      const id = String(m.tool_call_id ?? "")
      if (dropped.has(id)) continue
      if (!native || !names.has(id)) {
        flushImages()
        out.push({
          role: "user",
          text: `Result of ${names.get(id) || m.name || "the tool"} (call ${m.tool_call_id ?? "?"}):\n${text}`,
          images,
        })
        continue
      }
      if (images.length) pending.push(...images)
      out.push({ role: "tool", tool_call_id: id, text: text || (images.length ? "(the result's image follows)" : "(no output)") })
    } else {
      flushImages()
      out.push({ role: role === "system" ? "system" : "user", text, images })
    }
  }
  flushImages()

  const merged = []
  for (const m of out) {
    const images = m.images ?? []
    if (m.role === "tool") {
      merged.push(m)
      continue
    }
    if (m.role === "assistant") {
      const last = merged.at(-1)
      if (last && last.role === "assistant") {
        last.text = [last.text, m.text].filter(Boolean).join("\n\n")
        last.images = [...(last.images ?? []), ...images]
        if (m.calls) last.calls = [...(last.calls ?? []), ...m.calls]
        if (!last.text && !last.images.length && !last.calls) merged.pop()
        continue
      }
      if (!m.text && !images.length && !m.calls) continue
      merged.push({ role: "assistant", text: m.text, images, ...(m.calls ? { calls: m.calls } : {}) })
      continue
    }
    if (!m.text && !images.length) continue
    const last = merged.at(-1)
    if (last && last.role === m.role && m.role !== "system") {
      last.text = [last.text, m.text].filter(Boolean).join("\n\n")
      last.images = [...(last.images ?? []), ...images]
    } else merged.push({ role: m.role, text: m.text, images })
  }

  const mapped = merged.map((m) => {
    const content = [...(m.text ? [{ type: "text", text: m.text }] : []), ...(m.images ?? [])]
    if (m.calls) return { role: "assistant", content: content.length ? content : null, tool_calls: m.calls }
    if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id, content }
    return { role: m.role, content }
  })
  messages.splice(0, messages.length, ...mapped)
}

// normalizeAssistantToolCalls 把 OpenAI 的 tool_calls[].function 改名成上游的
// function_call，并丢弃没有 name 的调用（上游对缺 name 直接 2001）。
export function normalizeAssistantToolCalls(m) {
  if (!Array.isArray(m.tool_calls)) return
  const kept = []
  for (const tc of m.tool_calls) {
    if (!tc || typeof tc !== "object") continue
    if (tc.function && typeof tc.function === "object") {
      tc.function_call = tc.function
      delete tc.function
    }
    if (tc.function_call && typeof tc.function_call === "object") {
      const name = typeof tc.function_call.name === "string" ? tc.function_call.name.trim() : ""
      if (!name) continue
    }
    kept.push(tc)
  }
  if (!kept.length) delete m.tool_calls
  else m.tool_calls = kept
}

// normalizeToolChoice 把 OpenAI 的 tool_choice 折算成上游认的形态。
//
// 上游没有 tool_choice 语义上的分支：它能表达的只有「禁用工具」（不传 tools）
// 与「所有工具可选」。所以 none 必须删 tools 才真的生效；auto/required/具名
// 三者在上游无差别 —— 具名调用只能靠提示词引导，这是能力降级。
export function normalizeToolChoice(obj) {
  if (!("tool_choice" in obj)) return
  const tc = obj.tool_choice
  if (typeof tc === "string") {
    if (tc.trim().toLowerCase() === "none") {
      delete obj.tool_choice
      suppressTools(obj)
    }
    return
  }
  if (!tc || typeof tc !== "object") {
    delete obj.tool_choice
    return
  }
  const type = typeof tc.type === "string" ? tc.type.trim().toLowerCase() : ""
  if (type === "none") {
    delete obj.tool_choice
    suppressTools(obj)
  } else if (type === "auto" || type === "required") {
    obj.tool_choice = type
  } else if (type === "function") {
    const name = String(tc.function?.name ?? tc.name ?? "").trim()
    obj.tool_choice = name || "auto"
  } else {
    delete obj.tool_choice
  }
}

// suppressTools 清掉工具声明：上游用「有没有 tools」表达禁用，光删
// tool_choice 是无效的。
function suppressTools(obj) {
  delete obj.tools
  delete obj.functions
}

// normalizeTools 把每个工具的 parameters 从对象序列化成 JSON 字符串。
//
// 上游的 FunctionDefinition.parameters 是 string 类型，传对象直接 4001。
// Kimi/Moonshot 还要求工具参数符合它的 JSON Schema 方言，传对象时先重写一份
// 副本（不改客户端原来那份）。
export function normalizeTools(obj, { moonshot = false } = {}) {
  if (!Array.isArray(obj.tools) || !obj.tools.length) return
  const out = []
  for (const t of obj.tools) {
    if (!t || typeof t !== "object") continue
    const fn = t.function
    if (!fn || typeof fn !== "object") continue
    let p = fn.parameters
    if (moonshot && p && typeof p === "object") {
      p = structuredClone(p)
      moonshotSchema(p)
    }
    fn.parameters = typeof p === "string" ? p : JSON.stringify(p ?? {})
    out.push(t)
  }
  if (!out.length) delete obj.tools
  else obj.tools = out
}
