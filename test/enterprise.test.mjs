// 企业版（SaaS）账号：console 路由、席位额度、console 拒对话时的回落。
//
// 手边没有企业账号可实测，所以断言的是「按参考实现移植过来的口径」：
// 判据是登录回传的 host、席位池是钱而不是积分、分不清就报错不编数字。

import test from "node:test"
import assert from "node:assert/strict"

import { entResetOf, enterpriseUsage, isEnterprise, money, round, seatPoolOf, seatSpentOf, seatUsageWindow } from "../lib/enterprise.mjs"
import { makePlugin } from "../lib/plugin.mjs"
import { SITES } from "../lib/sites.mjs"
import { decryptBody } from "../lib/crypto.mjs"
import { fakeChatStream, readText, sse, startServer } from "./fake.mjs"

const CN = SITES["trae-cn"]
const CONSOLE = "console.enterprise.trae.cn"

// siteAt 把站点的 console 与消费网关都指到假上游上
const siteAt = (hosts) => ({
  ...CN,
  hosts: { ...CN.hosts, ...hosts },
  console: { ...CN.console, host: hosts.console ?? CN.console.host },
})

function fakeClient() {
  const saved = []
  return { saved, auth: { set: async ({ body }) => saved.push(body) } }
}

const goodAuth = (over = {}) => ({
  type: "oauth",
  access: "tok-1",
  refresh: "ref-1",
  expires: Date.now() + 3600_000,
  uid: "u-1",
  machineId: "machine-1",
  deviceId: "device-1",
  domain: "trae.cn",
  ...over,
})

async function loaderFor(site, auth, client = fakeClient()) {
  const hooks = await makePlugin(site)({ client })
  const loader = await hooks.auth.loader(async () => auth)
  return { hooks, loader, client }
}

// ---- 判据与额度 ------------------------------------------------------------------

test("isEnterprise：登录回传的 host 就是本站点 console 才算企业账号", () => {
  assert.equal(isEnterprise({ host: `https://${CONSOLE}` }, CN), true)
  assert.equal(isEnterprise({ host: CONSOLE }, CN), true)
  // 个人账号回传的是消费级域名
  assert.equal(isEnterprise({ host: "https://api.trae.cn" }, CN), false)
  assert.equal(isEnterprise({ host: "" }, CN), false)
  assert.equal(isEnterprise({}, CN), false)
  // 别的 console 不算
  assert.equal(isEnterprise({ host: "https://console.enterprise.trae.ai" }, CN), false)
})

test("seatPoolOf：席位池是钱；-1 与 PAYGO_UNLIMITED 是无上限；null/空是「没说」", () => {
  assert.deepEqual(seatPoolOf({ user_model_quota: { seat_pool_currency_quota: 4700 } }), { limit: 4700, unlimited: false })
  assert.deepEqual(seatPoolOf({ user_model_quota: { seat_pool_currency_quota: -1 } }), { limit: 0, unlimited: true })
  assert.deepEqual(seatPoolOf({ user_model_quota: { seat_pool_currency_quota: 9999999999 } }), { limit: 0, unlimited: true })
  // null / "" 是「console 没给池子」，不是 0
  assert.equal(seatPoolOf({ user_model_quota: { seat_pool_currency_quota: null } }), null)
  assert.equal(seatPoolOf({ user_model_quota: { seat_pool_currency_quota: "" } }), null)
  assert.equal(seatPoolOf({ user_model_quota: {} }), null)
  assert.equal(seatPoolOf({}), null)
})

test("seatSpentOf：只加账号自己那个席位（管理员会拿到整个租户）", () => {
  const v = {
    user_usage_list: [
      { user_id: "u-1", in_seat_detail: { chat_usage_details: [{ total_cost_currency: 1.5 }, { total_cost_currency: 0.5 }] } },
      { user_id: "u-2", in_seat_detail: { chat_usage_details: [{ total_cost_currency: 99 }] } },
    ],
  }
  assert.equal(seatSpentOf(v, "u-1"), 2)
  // 只一个席位：没给 uid 也能确定是它
  assert.equal(seatSpentOf({ user_usage_list: [{ user_id: "u-9", in_seat_detail: { chat_usage_details: [{ total_cost_currency: 3 }] } }] }, undefined), 3)
  // 多个席位又没 uid：不猜
  assert.equal(seatSpentOf(v, undefined), null)
  // 读失败（没有列表）不是花了 0
  assert.equal(seatSpentOf({}, "u-1"), null)
})

test("entResetOf：console 的 ResetTime 读成 ISO（毫秒与秒都认）", () => {
  assert.equal(entResetOf({ Data: { ResetTime: 1900000000000 } }), new Date(1900000000000).toISOString())
  assert.equal(entResetOf({ Data: { ResetTime: 1900000000 } }), new Date(1900000000000).toISOString())
  assert.equal(entResetOf({}), null)
})

test("seatUsageWindow：金额带币种；console 没给花费时不给 0，而是一个问号", () => {
  const w = seatUsageWindow({ limit: 4700 }, 130.5, "2026-12-01T00:00:00.000Z", "CNY")
  assert.equal(w.name, "Seat Usage")
  assert.equal(w.unit, "CNY")
  assert.equal(w.display, "¥130.50 / ¥4,700.00")
  assert.equal(w.amount, 130.5)
  assert.equal(w.limit, 4700)
  assert.equal(w.resetsAt, "2026-12-01T00:00:00.000Z")
  assert.ok(w.used > 2 && w.used < 3)

  const unknown = seatUsageWindow({ limit: 100 }, null, null, "USD")
  assert.equal(unknown.display, "? / $100.00")
  assert.equal(unknown.used, null)
  assert.equal(unknown.amount, undefined)
})

test("money / round：各站点用自己的币种符号", () => {
  assert.equal(money("CNY")(1234.5), "¥1,234.50")
  assert.equal(money("USD")(1234.5), "$1,234.50")
  // round 是「两位小数」，不做四舍五入的进位修正（1.005 的浮点值是 1.00499…）
  assert.equal(round(1.234), 1.23)
  assert.equal(round(1.236), 1.24)
})

// ---- 额度钩子 --------------------------------------------------------------------

test("usage：企业账号读 console 的席位池，消费积分只旁列", async () => {
  const fake = await startServer((req, res) => {
    if (req.url.includes("get_personal_quota")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ user_model_quota: { user_id: "u-1", seat_pool_currency_quota: 4700 } }))
      return
    }
    if (req.url.includes("get_user_model_usage")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ user_usage_list: [{ user_id: "u-1", in_seat_detail: { chat_usage_details: [{ total_cost_currency: 130.39 }] } }] }))
      return
    }
    if (req.url.includes("get_personal_core_data")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ Data: { ResetTime: 1900000000000 } }))
      return
    }
    // 消费级积分页：企业账号也应答，但只当旁列
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ code: 0, usage_summary: { total_amount: 4700, consumed_amount: 4.4 } }))
  })
  try {
    const site = siteAt({ console: fake.base, ug: fake.base })
    const { hooks } = await loaderFor(site, goodAuth({ host: `https://${CONSOLE}` }))
    const usage = await hooks.auth.usage(async () => goodAuth({ host: `https://${CONSOLE}` }))
    assert.equal(usage.plan, "Enterprise")
    assert.equal(usage.signIn, "kept")
    const seat = usage.windows.find((w) => w.name === "Seat Usage")
    assert.ok(seat, "席位池那条窗口要有")
    assert.equal(seat.limit, 4700)
    assert.equal(seat.amount, 130.39)
    assert.equal(seat.resetsAt, new Date(1900000000000).toISOString())
    // 消费积分旁列，且标了 aside（不能当路由依据）
    const credits = usage.windows.find((w) => w.name === "Credits")
    assert.ok(credits, "消费积分要旁列")
    assert.equal(credits.aside, true)
  } finally {
    await fake.close()
  }
})

test("usage：console 的 401（CN 实测认 IDE 令牌）要提示重新登录", async () => {
  const fake = await startServer((_req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ code: 1001, message: "not logged in" }))
  })
  try {
    const site = siteAt({ console: fake.base })
    const { hooks } = await loaderFor(site, goodAuth({ host: `https://${CONSOLE}` }))
    const usage = await hooks.auth.usage(async () => goodAuth({ host: `https://${CONSOLE}` }))
    assert.equal(usage.signIn, "expired")
    assert.match(usage.error, /重新登录/)
  } finally {
    await fake.close()
  }
})

test("usage：console 没给出席位池就报错，不给一张空卡片", async () => {
  const fake = await startServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ user_model_quota: {} }))
  })
  try {
    const site = siteAt({ console: fake.base })
    const { hooks } = await loaderFor(site, goodAuth({ host: `https://${CONSOLE}` }))
    const usage = await hooks.auth.usage(async () => goodAuth({ host: `https://${CONSOLE}` }))
    assert.match(usage.error, /没有给出席位池/)
  } finally {
    await fake.close()
  }
})

// ---- console 路由 -----------------------------------------------------------------

test("对话：企业账号打到它租户的 console，而不是消费网关", async () => {
  const hosts = []
  const fake = await startServer((req, res) => {
    hosts.push(req.headers.host ?? "")
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(fakeChatStream())
  })
  try {
    const site = siteAt({ console: fake.base, api: "http://127.0.0.1:1" })
    const { loader } = await loaderFor(site, goodAuth({ host: `https://${CONSOLE}` }))
    const res = await loader.fetch("https://x/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.equal(hosts.length, 1)
    assert.equal(hosts[0], new URL(fake.base).host, "打的是 console")
  } finally {
    await fake.close()
  }
})

test("对话：console 回 4245（这个席位不在 console 上对话）就换消费网关，并把标记存下来", async () => {
  const consoleHits = []
  const consumerHits = []
  const fake = await startServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    if (req.headers.host === new URL(fake.base).host && req.headers["x-request-pin"] === undefined) {
      res.end("{}")
      return
    }
    res.end(fakeChatStream())
  })
  // 两个独立的假上游：一个演 console（回 4245），一个演消费网关（正常）
  const consoleSrv = await startServer((req, res) => {
    consoleHits.push(req.url)
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(sse("error", { code: 4245, message: "seat is not served here" }))
  })
  const consumerSrv = await startServer((req, res) => {
    consumerHits.push(req.url)
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(fakeChatStream())
  })
  try {
    const site = siteAt({ console: consoleSrv.base, api: consumerSrv.base })
    const client = fakeClient()
    const { loader } = await loaderFor(site, goodAuth({ host: `https://${CONSOLE}` }), client)
    const res = await loader.fetch("https://x/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.ok(consoleHits.length >= 1, "先问过 console")
    assert.equal(consumerHits.length, 1, "console 拒了就换消费网关再问一次")
    // 标记跟账号一起存下来：下一次直接走消费网关
    assert.ok(client.saved.some((b) => b.consoleChat === false), "要记住这个席位不接 console 对话")
  } finally {
    await fake.close()
    await consoleSrv.close()
    await consumerSrv.close()
  }
})

test("对话：consoleChat 已标记的席位直接走消费网关，不再撞 4245", async () => {
  const consoleHits = []
  const consumerHits = []
  const consoleSrv = await startServer((_req, res) => {
    consoleHits.push(1)
    res.writeHead(500).end()
  })
  const consumerSrv = await startServer((_req, res) => {
    consumerHits.push(1)
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(fakeChatStream())
  })
  try {
    const site = siteAt({ console: consoleSrv.base, api: consumerSrv.base })
    const auth = goodAuth({ host: `https://${CONSOLE}`, consoleChat: false })
    const { loader } = await loaderFor(site, auth)
    const res = await loader.fetch("https://x/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.equal(consoleHits.length, 0, "标记过的不再打 console")
    assert.equal(consumerHits.length, 1)
  } finally {
    await consoleSrv.close()
    await consumerSrv.close()
  }
})

test("对话：个人账号不走 console（判据是登录回传的 host）", async () => {
  const consoleHits = []
  const consumerHits = []
  const consoleSrv = await startServer((_req, res) => {
    consoleHits.push(1)
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(fakeChatStream())
  })
  const consumerSrv = await startServer((_req, res) => {
    consumerHits.push(1)
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(fakeChatStream())
  })
  try {
    const site = siteAt({ console: consoleSrv.base, api: consumerSrv.base })
    const { loader } = await loaderFor(site, goodAuth({ host: "https://api.trae.cn" }))
    const res = await loader.fetch("https://x/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.equal(consoleHits.length, 0)
    assert.equal(consumerHits.length, 1)
  } finally {
    await consoleSrv.close()
    await consumerSrv.close()
  }
})

// ---- 企业内置模型 -----------------------------------------------------------------

test("企业内置模型（config_source 2）会出现在模型表里，且 api 指向 console", async () => {
  const list = {
    function_configs: [
      {
        function: "chat_v3",
        config_info_list: [
          { config_name: "ent-builtin", config_source: 2, display_config: { display_name: "企业内置" } },
          { config_name: "glm-5.2", display_config: { display_name: "GLM-5.2" } },
        ],
      },
    ],
  }
  const fake = await startServer((req, res) => {
    if (req.url.includes("batch_get_detail_param")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(list))
      return
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(fakeChatStream())
  })
  try {
    const site = siteAt({ console: fake.base, api: fake.base })
    const { hooks } = await loaderFor(site, goodAuth({ host: `https://${CONSOLE}` }))
    const provider = { id: "trae-cn", api: fake.base, console: fake.base, models: {} }
    const models = await hooks.provider.models(provider, { auth: goodAuth({ host: `https://${CONSOLE}` }) })
    assert.ok(models["ent-builtin"], "企业内置模型要在列表里")
    assert.equal(models["ent-builtin"].api.url, fake.base, "它的 api 指向 console")
    assert.equal(models["glm-5.2"].api.url, fake.base)
  } finally {
    await fake.close()
  }
})

test("企业内置模型的请求体要带 config_source / is_custom_model / model_name / provider（plugins#1258）", async () => {
  const bodies = []
  const list = {
    function_configs: [
      {
        function: "chat_v3",
        config_info_list: [
          {
            config_name: "ent-builtin",
            config_source: 2,
            model_detail_list: [{ model_name: "ent-builtin-v1", provider: "volc", max_tokens: 8000 }],
          },
        ],
      },
    ],
  }
  const fake = await startServer((req, res) => {
    if (req.url.includes("batch_get_detail_param")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(list))
      return
    }
    bodies.push(JSON.parse(decryptBody(req.body, req.headers["x-request-pin"], req.headers["x-requested-at"])))
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(fakeChatStream())
  })
  try {
    const site = siteAt({ console: fake.base, api: fake.base })
    const auth = goodAuth({ host: `https://${CONSOLE}` })
    const { hooks, loader } = await loaderFor(site, auth)
    await hooks.provider.models({ id: "trae-cn", api: fake.base, console: fake.base, models: {} }, { auth })
    await loader.fetch("https://x/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ent-builtin", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(bodies.length, 1)
    const b = bodies[0]
    // 不带这几个字段，Trae 会在自己的预设里找 config，对每个 function 回 4001
    assert.equal(b.config_source, 2)
    assert.equal(b.is_custom_model, true)
    assert.equal(b.model_name, "ent-builtin-v1")
    assert.equal(b.provider, "volc")
  } finally {
    await fake.close()
  }
})

test("普通模型的请求体不带企业字段（不要把个人账号当自定义模型发）", async () => {
  const bodies = []
  const list = { function_configs: [{ function: "chat_v3", config_info_list: [{ config_name: "glm-5.2" }] }] }
  const fake = await startServer((req, res) => {
    if (req.url.includes("batch_get_detail_param")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(list))
      return
    }
    bodies.push(JSON.parse(decryptBody(req.body, req.headers["x-request-pin"], req.headers["x-requested-at"])))
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(fakeChatStream())
  })
  try {
    const site = siteAt({ console: fake.base, api: fake.base })
    const auth = goodAuth({ host: "https://api.trae.cn" })
    const { hooks, loader } = await loaderFor(site, auth)
    await hooks.provider.models({ id: "trae-cn", api: fake.base, models: {} }, { auth })
    await loader.fetch("https://x/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    const b = bodies[0]
    assert.equal(b.config_source, undefined)
    assert.equal(b.is_custom_model, undefined)
    assert.equal(b.provider, undefined)
  } finally {
    await fake.close()
  }
})
