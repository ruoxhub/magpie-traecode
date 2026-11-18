// 企业版（SaaS / SSO）账号：console 路由、席位额度、企业内置模型。
//
// 移植自上一版插件（apps/plugins/packages/trae）的真账号实测：
//
//	① 企业账号的授权页会把租户的 console（console.enterprise.trae.cn）当作账号
//	   的 host 回传。它既服务这个账号的模型，也持有它的用量——所以「登录时是不是
//	   企业账号」的判据就是这个 host，不是某个字段。
//	② 企业席位在 console 上按钱计（席位池 seat_pool_currency_quota），不在消费级
//	   积分页上。消费页对这类账号也应答，但实测真调用并不动它（两次调用把 console
//	   的花费推了 ￥0.0002，积分停在 4.4 / 4700），所以只能当旁列，不能当额度。
//	③ console 不是每个租户都接对话：#1127 的席位对每个 function / 模型都回 4245，
//	   #1155 的席位能正常对话。被拒的席位要标记（consoleChat: false，跟账号一起存），
//	   同一个请求换到消费网关再问一次，之后也从网关读模型表。
//
// 一个都不能实测（手边没有企业账号），所以这里只写「证据说了什么」，判不准的地方
// 宁可报错也不编数字。

const trimSlash = (s) => String(s ?? "").replace(/\/+$/, "")

// isEnterprise 判断这次登录是不是企业（SaaS）账号：登录时回传的 host 就是本站点的
// console。个人账号回传的是消费级域名，或者什么都不回。
//
// 带不带协议头都认：凭证里的 host 可能是归一化过的 URL，也可能是裸域名。
export function isEnterprise(a, site) {
  const named = String(site?.console?.consoleHost ?? "").toLowerCase()
  if (!named || !a?.host) return false
  const raw = String(a.host).trim()
  let hostname
  try {
    hostname = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname.toLowerCase()
  } catch {
    return false
  }
  return hostname === named
}

// PAYGO_UNLIMITED 是 console 的「没有上限」：按量付费的池子会被发这个值
// （9999999999）。它不是一张卡片该显示的上限。
const PAYGO_UNLIMITED = 1e9

// seatPoolOf 读企业账号的席位额度（seat_pool_currency_quota，单位是本站点的钱）。
//
// 池子被发 PAYGO_UNLIMITED 或负数 = 无上限（跟消费页的 -1 一个意思）；发 null / ""
// 是「console 没给池子」，不是 0——Number() 会把两者都读成 0，那会画出一条「额度
// 为零」的卡片，而不是「console 没说」。
export function seatPoolOf(v) {
  const q = v?.user_model_quota
  if (!q) return null
  const raw = q.seat_pool_currency_quota
  if (raw === null || raw === undefined || raw === "") return null
  const limit = Number(raw)
  if (!Number.isFinite(limit)) return null
  if (limit < 0 || limit >= PAYGO_UNLIMITED) return { limit: 0, unlimited: true }
  return { limit, unlimited: false }
}

// seatSpentOf 把企业账号的模型花费加起来（每个模型的 total_cost_currency）。
//
// console 自己不给总数（seat_total_cost_currency 是 null），所以只能求和；答案里
// 没提到的模型算没花钱。
//
// 只算账号自己那个席位：console 对管理员会回租户下所有席位，全加起来就是把整个
// 租户的花费显示在一个人卡片上。自己的席位是 quota 里点名的那个
// （user_model_quota.user_id）。分不清（多个席位、又没有 id 可挑）时不猜，返回
// null——读失败不等于花了 0。
export function seatSpentOf(v, uid) {
  const list = v?.user_usage_list
  if (!Array.isArray(list)) return null
  const me = uid === undefined || uid === null || uid === "" ? null : String(uid)
  const ids = new Set(list.map((u) => (u?.user_id === undefined || u?.user_id === null ? "" : String(u.user_id))).filter((s) => s !== ""))
  let seats = list
  if (ids.size > 0) {
    const want = me ?? (ids.size === 1 ? [...ids][0] : null)
    if (want === null) return null
    seats = list.filter((u) => String(u?.user_id ?? "") === want)
    if (seats.length === 0) return null
  }
  let used = 0
  for (const u of seats) {
    for (const m of u?.in_seat_detail?.chat_usage_details ?? []) {
      const c = Number(m?.total_cost_currency)
      if (Number.isFinite(c) && c > 0) used += c
    }
  }
  return used
}

// entResetOf 是席位池的重置时间（ISO 字符串），取自 console 的 ResetTime。
// 用量页那句「席位额度将于 <date> 重置」读的是同一个字段，所以卡片与页面报一个日期。
export function entResetOf(v) {
  const t = whenOf(v?.Data?.ResetTime)
  return t > 0 ? new Date(t).toISOString() : null
}

// whenOf 把上游的到期时间读成毫秒：秒、毫秒、ISO 字符串都认，读不出返回 0。
function whenOf(v) {
  if (v === undefined || v === null || v === "") return 0
  if (typeof v === "string" && !/^\d+$/.test(v.trim())) {
    const t = Date.parse(v)
    return Number.isNaN(t) ? 0 : t
  }
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e11 ? n * 1000 : n
}

// round 把金额压到两位小数。
export const round = (n) => Math.round(n * 100) / 100

// money 是本站点 console 的钱：CN 是元，国际版是美元。console 自己的构建按部署
// 选符号（volcengine ¥、byteplus $），所以各站点用各自的。
export function money(currency) {
  const symbol = currency === "USD" ? "$" : "¥"
  return (n) => symbol + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// seatUsageWindow 是席位池那条窗口：池子是上限，模型自己的花费是已用，单位是本
// 站点的钱，重置时间跟 console 的周期走。
//
// 计数骑在窗口上（amount / limit），跟消费窗口一样，让 magpie 在窗口那一行说它；
// display 带上面元符号（卡片自己那一行认不出币种，yetone/magpie#694）。
//
// console 没回答花费（used === null）不等于花了 0：窗口不给百分比也不给金额，
// display 用问号标池子，让 magpie 读成「不知道」，而不是「一点都没花」。
export function seatUsageWindow(pool, used, until, currency) {
  const m = money(currency)
  const w = {
    name: "Seat Usage",
    display: used === null ? `? / ${m(pool.limit)}` : `${m(used)} / ${m(pool.limit)}`,
    limit: round(pool.limit),
    unit: currency === "USD" ? "USD" : "CNY",
  }
  if (used === null) w.used = null
  else {
    w.used = Math.round(Math.max(0, Math.min(100, (used / pool.limit) * 100)) * 100) / 100
    w.amount = round(used)
  }
  if (until) w.resetsAt = until
  return w
}

// consoleHeaders 是 console 的请求头。CN 实测它认 IDE 自己的令牌，所以跟对话那套
// 同一份身份头（SOLO 头），只是 Accept 要 JSON。
export function consoleHeaders({ token, uid, deviceId, machineId }, { headers }) {
  return headers({ access: token, uid, deviceId, machineId }, { stream: false })
}

// consolePost 发一次 console 请求，返回解析后的响应体与状态。
export async function consolePost(site, path, { token, uid, deviceId, machineId } = {}, body = {}, { signal, headers } = {}) {
  const base = trimSlash(site?.console?.host)
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: consoleHeaders({ token, uid, deviceId, machineId }, { headers }),
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(20000),
  })
  const text = await res.text()
  let v = null
  try {
    v = JSON.parse(text)
  } catch {
    v = null
  }
  return { status: res.status, v, text }
}

// enterpriseUsage 读一个企业账号的额度卡：席位池 + （旁列的）消费积分。
//
// 返回 magpie 的 usage 钩子要的形状。读不出来时说清楚是哪一步没读成，而不是给一张
// 空卡片（#1143）。
export async function enterpriseUsage(site, a, { headers, signal, creditsOf } = {}) {
  const c = site.console
  const who = { token: a.access, uid: a.uid, deviceId: a.deviceId, machineId: a.machineId }
  const [quota, spent, core] = await Promise.all([
    consolePost(site, c.quota.path, who, {}, { signal, headers }),
    consolePost(site, c.spent.path, who, {}, { signal, headers }).catch(() => null),
    consolePost(site, c.core.path, who, {}, { signal, headers }).catch(() => null),
  ])
  if (quota.status === 401 && c.takesIdeToken) return { error: `${site.name} 的登录已失效，请重新登录`, signIn: "expired" }
  if (quota.status >= 400 || !quota.v) return { error: `${site.name} 的席位额度读不出来：HTTP ${quota.status}`, signIn: "kept", user: a.name }

  const pool = seatPoolOf(quota.v)
  if (!pool) return { error: `${site.name} 的 console 没有给出席位池`, signIn: "kept", user: a.name }

  const out = { plan: "Enterprise", user: a.name || a.uid, signIn: "kept" }
  const windows = []
  if (pool.unlimited) out.balance = "unlimited"
  else if (pool.limit > 0) {
    windows.push(seatUsageWindow(pool, spent?.v ? seatSpentOf(spent.v, quota.v?.user_model_quota?.user_id) : null, entResetOf(core?.v), c.money))
  }
  // 消费级积分：这类账号在消费页上也有一行，但实测真调用并不动它，所以只旁列
  if (creditsOf) {
    const cc = creditsOf(a.credits)
    if (cc && !cc.unlimited && cc.limit > 0) {
      const w = {
        name: "Credits",
        used: Math.max(0, Math.min(100, (cc.used / cc.limit) * 100)),
        display: `${round(cc.used)} / ${round(cc.limit)}`,
        amount: round(cc.used),
        limit: round(cc.limit),
        unit: "credits",
        aside: true,
      }
      if (cc.until) w.resetsAt = new Date(cc.until).toISOString()
      if (cc.until && cc.lapsing > 0) Object.assign(w, { runsOutAt: new Date(cc.until).toISOString(), runsOut: round(cc.lapsing) })
      windows.push(w)
    }
  }
  if (windows.length) out.windows = windows
  else if (!out.balance) {
    return {
      error: `${site.name} 的席位池是 ¥${pool.limit}，积分页没有可用额度`,
      signIn: "kept",
      user: a.name || a.uid,
    }
  }
  return out
}
