// 模型表：batch_get_detail_param，对齐 llm-api 的
// internal/relay/channel/trae/fetch_models.go。
//
// 只问 chat_v3 一张表：广告出去的模型必须就是对话会用的那条通道，否则「列表里
// 有、一点就 4001」。
//
// 端点同时决定「哪些模型能用」，所以过滤规则与 Go 侧一致：
// config_switch 为 false、is_invisible_to_user 为 true、usage 不是对话类、
// custom_model_ 前缀、重名，全部剔除。

import { CHAT_FUNCTION, EP, FUNCTIONS } from "./sites.mjs"
import { soloHeaders } from "./headers.mjs"

const trimSlash = (s) => String(s ?? "").replace(/\/+$/, "")

// fetchModels 拉模型表，返回聚合后的 [{ id, name, fn, ... }]。
//
// 一次问所有 function（batch_get_detail_param 本来就支持多张表）：只问 chat_v3 会
// 漏掉 SOLO 各模式独有的模型（solo_agent 79 个，deepseek-v4.1-flash 先出现在它
// 那里）；只问一张表则「列表里有、一点就 4001」。
//
// 失败抛错：由调用方决定是回落到静态清单还是把错误上抛（读不到清单不该让整个
// provider 的模型列表消失）。
//
async function postModelTable(site, auth, path, body, signal) {
  const url = `${trimSlash(site.hosts.api)}${path}`
  const res = await fetch(url, {
    method: "POST",
    headers: { ...soloHeaders(auth, { stream: false, site }), Referer: url },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(20000),
  })
  const text = await res.text()
  if (res.status >= 400) throw new Error(`${site.name} 的模型表读不出来：HTTP ${res.status} ${text.slice(0, 120)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${site.name} 的模型表不是 JSON`)
  }
}

export async function fetchModels(site, auth, { signal } = {}) {
  const functions = Array.isArray(site.functions) && site.functions.length ? site.functions : [CHAT_FUNCTION]
  const batchBody = {
    functions,
    agent_type: "",
    current_config_info: { config_name: "", is_custom_model: false },
    mode_type: 0,
    access_type: 0,
    ab_force_vids: "",
    ab_autotest_advanced_mode: 0,
    show_custom_model: true,
  }
  let why = null
  let lists = null
  try {
    const env = await postModelTable(site, auth, EP.models, batchBody, signal)
    const got = listsOf(env, functions)
    if (Object.values(got).some((l) => l.length)) lists = got
  } catch (e) {
    why = e
  }
  // batch 给空（或失败）时，像 IDE 那样一张表一张表问 get_detail_param。
  // 两个端点都拿不到模型才算读失败，不能把空表当「账号没有模型」。
  if (!lists) {
    const got = await Promise.allSettled(
      functions.map((fn) =>
        postModelTable(
          site,
          auth,
          EP.detailParam,
          {
            function: fn,
            config_names: null,
            need_prompt: false,
            current_config_info: null,
            poly_prompt: true,
            mode_type: null,
            agent_type: null,
          },
          signal,
        ).then((env) => {
          const arr = env?.config_info_list ?? env?.data?.config_info_list ?? []
          return Array.isArray(arr) ? arr.filter((c) => c?.config_name) : []
        }),
      ),
    )
    if (why && got.every((g) => g.status === "rejected")) throw why
    if (got.some((g) => g.status === "fulfilled" && g.value.length)) {
      lists = {}
      got.forEach((g, i) => {
        if (g.status === "fulfilled") lists[functions[i]] = g.value
      })
    } else if (why) {
      throw why
    } else {
      throw new Error(`${site.name} 的模型表是空的（batch_get_detail_param 与 get_detail_param 都没有模型）`)
    }
  }
  const list = aggregateModels(lists)
  if (!list.length) throw new Error(`${site.name} 的模型表是空的`)
  return list
}

// listsOf 把响应拆成 { function: 条目[] }。
//
// 两种信封都认：function_configs（按 function 分组）与顶层 config_info_list
// （老形态，当作 chat_v3 那一张）。
export function listsOf(env, functions = FUNCTIONS) {
  const out = {}
  const groups = Array.isArray(env?.function_configs) ? env.function_configs : []
  if (groups.length) {
    for (const g of groups) {
      const fn = String(g?.function ?? "")
      if (functions.length && !functions.includes(fn)) continue
      if (!Array.isArray(g.config_info_list)) continue
      out[fn] = [...(out[fn] ?? []), ...g.config_info_list.filter((c) => c?.config_name)]
    }
    return out
  }
  const old = Array.isArray(env?.config_info_list) ? env.config_info_list : []
  if (old.length) out[CHAT_FUNCTION] = old.filter((c) => c?.config_name)
  return out
}

// devModelOf 是条目真正拿来跑请求的模型（`model_name` 以 __dev 结尾的那个）。
// 有它说明这张表是 Trae 自己服务这个模型的通道，比没有的更可信。
export function devModelOf(c) {
  const list = Array.isArray(c?.model_detail_list) ? c.model_detail_list : []
  return list.find((d) => /__dev$/.test(String(d?.model_name ?? "")))
}

// aggregateModels 把多张 function 表合成一张模型清单，并给出「哪个模型走哪张表」。
//
// 同一个模型可能被多张表列出，选哪张不是随机的：Trae 按「服务它的那张表」计费与
// 计用量，选错就会出现「能对话但用量明细名字不对」甚至 4001。判定顺序：
//
//	① 条目里点名了 __dev 模型的优先（那是 Trae 真正服务它的通道）；
//	② 名字没串台的优先：同一张表里另一个模型也叫这个名字，说明这张表把 A 的
//	   展示名给了 B（chat_v3 曾把 deepseek-v4.1-flash 叫成「DeepSeek-V4-Flash
//	   正式版」，和 DeepSeek-V4-Flash-Official 撞名）；
//	③ 名字跟「多数表一致的那个名字」相同的优先；
//	④ 以上都平手时，声明了档位的优先（请求要拿它的 reasoning_effort_config
//	   校验档位名，没声明的会让模型白丢档位）。
//
// 返回值里每项带 fn（走哪张表），plugin.mjs 的请求路径与回退都靠它。
export function aggregateModels(lists = {}, site = null) {
  const entries = Object.entries(lists).flatMap(([fn, list]) => (Array.isArray(list) ? list.map((m) => ({ fn, m })) : []))
  const chat = entries.filter(({ m }) => isChatModel(m, site))
  if (!chat.length) return []

  // 每个 id 被各表叫成什么名字、各叫了几次
  const names = new Map()
  for (const { m } of chat) {
    const id = String(m.config_name)
    const by = names.get(id) ?? new Map()
    const name = displayNameOf(m, id)
    by.set(name, (by.get(name) ?? 0) + 1)
    names.set(id, by)
  }
  // 多数表一致的那个名字；平手算没有共识
  const agreed = new Map()
  for (const [id, by] of names) {
    const top = Math.max(...by.values())
    const most = [...by].filter(([, n]) => n === top)
    agreed.set(id, most.length === 1 ? most[0][0] : "")
  }
  // 串台：这个名字在同表里属于另一个 id
  const misnamed = ({ fn, m }) => {
    const id = String(m.config_name)
    const name = displayNameOf(m, id)
    if (!(names.get(id)?.size > 1)) return false
    return (lists[fn] ?? []).some((o) => isChatModel(o, site) && String(o.config_name) !== id && displayNameOf(o, String(o.config_name)) === name)
  }

  const worth = (e) => {
    const { m } = e
    const base = (devModelOf(m) ? 2 : 0) + (misnamed(e) ? 0 : 1) + (displayNameOf(m, String(m.config_name)) === agreed.get(String(m.config_name)) ? 1 : 0)
    return base * 2 + (effortsOf(m).efforts.length ? 1 : 0)
  }

  const best = new Map() // id → { m, fn, worth }
  for (const e of chat) {
    const id = String(e.m.config_name)
    const was = best.get(id)
    const w = worth(e)
    if (!was || w > was.worth) best.set(id, { ...e, worth: w })
  }

  const out = []
  for (const [id, { m, fn }] of best) {
    const { efforts, traeOptions } = effortsOf(m)
    const thinking = m?.reasoning_effort_config?.support_thinking === true || efforts.length > 0
    out.push({
      id,
      fn,
      name: displayNameOf(m, id),
      efforts,
      traeOptions,
      defaultEffort: effortNameOf(m?.reasoning_effort_config?.default_level),
      reasoning: thinking,
      context: contextOf(m),
      output: outputOf(m),
      images: m?.display_config?.multimodal === true,
      toolcall: extraOf(m)?.native_function_call !== false,
      rate: rateOf(m),
      // 企业内置模型（config_source 2）：按自定义模型发给上游，见 payload.mjs
      enterprise: Number(m?.config_source) === 2,
      ...(Number(m?.config_source) === 2
        ? {
            provider: String(m.provider ?? devModelOf(m)?.provider ?? ""),
            // 请求体要报 model_name，它在这个条目的 model_detail_list 里
            modelName: String(devModelOf(m)?.model_name ?? (Array.isArray(m.model_detail_list) ? m.model_detail_list.find((d) => d?.model_name)?.model_name : "") ?? ""),
            details: Array.isArray(m.model_detail_list) ? m.model_detail_list : [],
          }
        : {}),
    })
  }
  return out
}

// 客户端说的档位名 → Trae 自己的档位名。两张名字表不是同一套：客户端与 magpie
// 说的是 low / medium / high / xhigh / max，Trae 的模型条目给的是
// light / medium / high / extra_high / max（上一版插件实测）。
//
// 这里对外只报客户端的名字（客户端认的就是这套），发请求时再翻回 Trae 的名字
// （见 plugin.mjs 的 translateEffort）。
const LEVELS = { light: "low", medium: "medium", high: "high", extra_high: "xhigh", max: "max" }

// effortsOf 读一个模型条目声明的档位，用客户端的名字、按上游的顺序。
//
// 声明了才会报；条目里有本构建认不出的档位名时当「没有档位」处理（上一版插件
// 用 null 区分「不接档位」与「名字不认识」，这里两者都不报）。
//
// traeOptions 原样带回：发请求时要拿它校验翻出来的名字上游认不认。
export function effortsOf(entry) {
  const cfg = entry?.reasoning_effort_config
  const options = Array.isArray(cfg?.options) ? cfg.options.filter((o) => typeof o === "string") : []
  const known = options.filter((o) => LEVELS[o])
  if (!known.length) return { efforts: [], traeOptions: [] }
  const efforts = known.map((o) => LEVELS[o])
  // 最高档是 extra_high 的模型（没有 max）也报 max，发请求时按 extra_high 发
  if (known.includes("extra_high") && !known.includes("max")) efforts.push("max")
  return { efforts, traeOptions: known }
}

// isChatModel 是一条模型表条目能不能当对话模型用。
//
// 规则来自 fetch_models.go（config_switch / is_invisible_to_user / usage /
// custom_model_ 前缀），加上上一版插件实测的两条：
//   - 企业内置模型（config_source 2）不走自定义模型的剔除：它们由 Trae 用租户
//     的 provider 提供，席位能直接选（plugins#1258）；管理员关掉的（status false）
//     仍然剔除。
//   - is_invisible_to_user 只在站点声明 hidesInvisible 时才剔除（Global 的表用它
//     藏 Auto 模式通道与按量付费的双胞胎，CN 的表不藏）。
export function isChatModel(c, site = null) {
  if (!c || typeof c !== "object") return false
  const id = String(c.config_name ?? "").trim()
  if (!id) return false
  const enterprise = Number(c.config_source) === 2
  if (enterprise) return c.status !== false && !(site?.hidesInvisible && c.is_invisible_to_user === true)
  if (c.config_switch === false) return false
  if (c.is_invisible_to_user === true) return false
  const usage = String(c.usage ?? "")
  if (usage && usage !== "chat_completion" && usage !== "custom_model") return false
  if (id.startsWith("custom_model_")) return false
  return true
}

// modelsOf 按 Go 侧规则从单张响应里挑模型（保留给单表调用方与测试）。
//
// 多表聚合走 aggregateModels；这里只是「一张表」的退化情形。
export function modelsOf(env, site = null) {
  return aggregateModels(listsOf(env), site)
}

// displayNameOf 读上游给的展示名。
//
// 字段名取上一版插件在同一端点上实测过的三个位置；都没有就用 config_name。
// Go 侧不读展示名（服务端不需要），这里读是为了列表里不至于全是内部 id。
export function displayNameOf(c, id) {
  const name =
    c?.display_config?.display_name ||
    c?.display_name ||
    c?.display_model_name ||
    ""
  return String(name).trim() || id
}

// effortNameOf 把 Trae 的档位名翻成客户端认的名字（见 LEVELS）。
export function effortNameOf(name) {
  return LEVELS[String(name ?? "")] ?? ""
}

// parseJSONField 读上游那种「字段是 JSON 字符串」的嵌套配置。
export function parseJSONField(v) {
  if (v && typeof v === "object") return v
  if (typeof v !== "string" || !v.trim()) return null
  try {
    const out = JSON.parse(v)
    return out && typeof out === "object" ? out : null
  } catch {
    return null
  }
}

// contextOf 读上下文窗口：普通对话走 dev，缺它时取最大值。
export function contextOf(c) {
  const w = c?.context_window_tokens
  if (!w || typeof w !== "object") return 0
  const dev = Number(w.dev)
  if (Number.isFinite(dev) && dev > 0) return dev
  const nums = Object.values(w)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0)
  return nums.length ? Math.max(...nums) : 0
}

// outputOf 读输出上限（条目顶层不给，在 model_detail_list 里）。
export function outputOf(c) {
  const nums = (Array.isArray(c?.model_detail_list) ? c.model_detail_list : [])
    .map((d) => Number(d?.max_tokens))
    .filter((n) => Number.isFinite(n) && n > 0)
  return nums.length ? Math.max(...nums) : 0
}

// extraOf 读 extra_config（JSON 字符串），里面有 native_function_call 这类开关。
export function extraOf(c) {
  return parseJSONField(c?.extra_config)
}

// rateOf 读 credits 倍数（`display_contact_config.consumption_rate.data.rate`）。
//
// 倍数是真会花的钱：magpie 的 rate 用来比价与路由，0 = 不要钱。读不到就是未知
// （undefined），不能当 0 —— 那会让路由把付费模型当免费优先用。
export function rateOf(c) {
  const dc = parseJSONField(c?.display_contact_config)
  const raw = dc?.consumption_rate?.data?.rate
  const n = Number(raw)
  return raw === null || raw === undefined || raw === "" || !Number.isFinite(n) ? undefined : n
}

// staticModels 是拉不到时的兜底清单（sites.mjs 里的常量）。
export function staticModels(site) {
  return site.models.map((id) => ({
    id,
    fn: CHAT_FUNCTION,
    name: id,
    efforts: [],
    traeOptions: [],
    defaultEffort: "",
    reasoning: false,
    context: 0,
    output: 0,
    images: false,
    toolcall: true,
    rate: undefined,
    enterprise: false,
  }))
}

// modelsFrom 把模型列表转成 config 钩子要的 models 映射。
export function modelsFrom(list) {
  const out = {}
  for (const m of list) {
    const efforts = Array.isArray(m.efforts) ? m.efforts : []
    out[m.id] = {
      name: m.name,
      limit: { context: m.context ?? 0, output: m.output ?? 0 },
      tool_call: m.toolcall !== false,
      reasoning: m.reasoning === true,
      // 档位：只有上游声明了才有，名字用客户端认的那套
      ...(efforts.length ? { variants: Object.fromEntries(efforts.map((e) => [e, {}])) } : {}),
      attachment: m.images === true,
      modalities: {
        input: m.images === true ? ["text", "image"] : ["text"],
        output: ["text"],
      },
      // magpie 自己的：免费模型路由会优先用；rate 只在真读到才写（未知不是 0）
      ...(m.rate === 0 ? { free: true } : {}),
      ...(typeof m.rate === "number" ? { rate: m.rate } : {}),
    }
  }
  return out
}
