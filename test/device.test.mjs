// 设备域的单测：设备绑定续期（DeviceProof）与本机客户端设备号复用。
//
// 这两块修的是「签到吃了 9074」这个真实故障，所以断言的是发出去的字节：
// DeviceProof 能不能用公钥验过、设备号是不是客户端自己那个。

import test from "node:test"
import assert from "node:assert/strict"
import { createVerify, generateKeyPairSync, createHash, createCipheriv } from "node:crypto"
import { mkdtemp, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  boundExchange,
  chatDevice,
  clientDecode,
  clientDevice,
  clientProfiles,
  clientStoragePaths,
  deviceInfoOf,
  newDeviceIDs,
  newDeviceKey,
  ownClient,
  proofOf,
  thisMachine,
} from "../lib/device.mjs"
import { renewToken } from "../lib/oauth.mjs"
import { ugProfileFor } from "../lib/account.mjs"
import { SITES } from "../lib/sites.mjs"
import { startServer } from "./fake.mjs"

const siteAt = (base) => ({ ...SITES["trae-cn"], hosts: { ...SITES["trae-cn"].hosts, oauth: base } })

test("proofOf：签名内容就是方法/路径/客户端/refresh/时间戳/nonce 各占一行，且公钥验得过", () => {
  const k = newDeviceKey()
  const p = proofOf("/trae/api/v3/oauth/ExchangeToken", "en1oxy7wnw8j9n", "rt-1", k.devicePrivateKey, 1700000000, "n1")
  assert.equal(p.Timestamp, 1700000000)
  assert.equal(p.Nonce, "n1")
  const text = ["POST", "/trae/api/v3/oauth/ExchangeToken", "en1oxy7wnw8j9n", "rt-1", "1700000000", "n1"].join("\n")
  const v = createVerify("sha256").update(Buffer.from(text)).verify(k.devicePublicKey, Buffer.from(p.Signature, "base64"))
  assert.equal(v, true, "DeviceProof 必须能用配对的公钥验过")
})

test("proofOf：换一段文本就验不过（签名确实绑在内容上）", () => {
  const k = newDeviceKey()
  const p = proofOf("/a", "c", "rt", k.devicePrivateKey, 1, "n")
  const bad = ["POST", "/b", "c", "rt", "1", "n"].join("\n")
  assert.equal(createVerify("sha256").update(Buffer.from(bad)).verify(k.devicePublicKey, Buffer.from(p.Signature, "base64")), false)
})

test("deviceInfoOf：带上设备号、机器码与公钥（续期靠它把 JWT 绑到设备上）", () => {
  const k = newDeviceKey()
  const info = deviceInfoOf({ deviceId: "123456789012345", machineId: "m1", devicePublicKey: k.devicePublicKey }, { platform: "SOLO_PC", version: "0.1.64" }, SITES["trae-cn"])
  assert.equal(info.DeviceID, "123456789012345")
  assert.equal(info.MachineID, "m1")
  assert.equal(info.PlatformCode, "SOLO_PC")
  assert.equal(info.ClientVersion, "0.1.64")
  assert.match(info.DevicePublicKey, /BEGIN PUBLIC KEY/)
  assert.equal(info.DeviceBrand, SITES["trae-cn"].brand)
})

test("boundExchange：按候选表逐个试，第一个认的就返回，并把设备密钥带回来", async () => {
  const seen = []
  const fake = await startServer(async (req, res) => {
    seen.push(JSON.parse(req.body))
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ Result: { Token: "new-access", RefreshToken: "new-refresh", TokenExpireAt: 1900000000 } }))
  })
  try {
    const got = await boundExchange({ access: "old", refresh: "rt", deviceId: "d", machineId: "m" }, siteAt(fake.base))
    assert.equal(got.access, "new-access")
    assert.equal(got.refresh, "new-refresh")
    assert.equal(got.bound, true)
    assert.ok(got.devicePrivateKey, "第一次续期要生成并带回设备密钥")
    assert.equal(seen.length, 1)
    assert.equal(seen[0].ClientID, "en1oxy7wnw8j9n")
    assert.equal(seen[0].RefreshToken, "rt")
    // DeviceProof 的签名必须能用同一份 DeviceInfo 里的公钥验过
    const text = ["POST", "/trae/api/v3/oauth/ExchangeToken", seen[0].ClientID, "rt", String(seen[0].DeviceProof.Timestamp), seen[0].DeviceProof.Nonce].join("\n")
    assert.equal(createVerify("sha256").update(Buffer.from(text)).verify(seen[0].DeviceInfo.DevicePublicKey, Buffer.from(seen[0].DeviceProof.Signature, "base64")), true)
  } finally {
    await fake.close()
  }
})

test("boundExchange：候选身份全被拒才抛最后一个错误（refresh 不会被花掉）", async () => {
  let n = 0
  const fake = await startServer((_req, res) => {
    n++
    res.writeHead(400, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ code: 10101, message: "client not matched" }))
  })
  try {
    await assert.rejects(() => boundExchange({ refresh: "rt", deviceId: "d", machineId: "m" }, siteAt(fake.base)), /设备绑定续期失败/)
    assert.equal(n, SITES["trae-cn"].deviceExchange.as.length, "每个候选身份都试过")
  } finally {
    await fake.close()
  }
})

test("renewToken：设备绑定那条路通了就不走 /cloudide/…，且带回设备密钥", async () => {
  const paths = []
  const fake = await startServer((req, res) => {
    paths.push(req.url)
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ Result: { Token: "bound", RefreshToken: "rt2", TokenExpireAt: 1900000000 } }))
  })
  try {
    const got = await renewToken(siteAt(fake.base), { refresh: "rt", access: "old", deviceId: "d", machineId: "m" })
    assert.equal(got.access, "bound")
    assert.equal(got.bound, true)
    assert.deepEqual(paths, ["/trae/api/v3/oauth/ExchangeToken"])
  } finally {
    await fake.close()
  }
})

test("renewToken：设备绑定失败就回落到 /cloudide/…（老路径不变）", async () => {
  const paths = []
  const fake = await startServer((req, res) => {
    paths.push(req.url)
    res.writeHead(200, { "Content-Type": "application/json" })
    // 第一条（设备绑定）拒掉，第二条（/cloudide）认
    if (req.url.includes("/trae/api/v3/oauth/")) {
      res.end(JSON.stringify({ code: 10101, message: "client not matched" }))
      return
    }
    res.end(JSON.stringify({ Result: { Token: "plain", RefreshToken: "rt2", TokenExpireAt: 1900000000 } }))
  })
  try {
    const got = await renewToken(siteAt(fake.base), { refresh: "rt", deviceId: "d", machineId: "m" })
    assert.equal(got.access, "plain")
    // 两个候选身份各试一次，都不认才回落到 /cloudide/…
    assert.equal(paths.length, SITES["trae-cn"].deviceExchange.as.length + 1)
    assert.match(paths.at(-1), /^\/cloudide\/api\/v3\/trae\/oauth\/ExchangeToken/)
    assert.ok(got.devicePrivateKey, "回落路径也要带回设备密钥，下次续期还用同一把")
  } finally {
    await fake.close()
  }
})

// ---- 本机客户端 ------------------------------------------------------------------

test("clientStoragePaths：按平台列出 profile 路径，Windows 上两个根相同的只算一次", () => {
  const win = clientStoragePaths("win32", "C:\\Users\\u", { APPDATA: "C:\\Users\\u\\AppData\\Roaming" })
  const names = win.map((p) => p.split("\\").at(-4))
  assert.deepEqual([...new Set(names)], ["Trae CN", "TRAE SOLO CN", "trae-cn"], "同一个根不重复")
  assert.equal(win.length, 3)
  // 显式给了另一个根才是两套
  assert.equal(clientStoragePaths("win32", "C:\\Users\\u", { APPDATA: "D:\\Roaming" }).length, 6)
  assert.ok(clientStoragePaths("darwin", "/Users/u", {}).every((p) => p.includes("Application Support")))
  // join 用的是本机平台的分隔符（Windows 上会把 / 归一成 \\），所以只断言各段
  assert.ok(clientStoragePaths("linux", "/home/u", {}).every((p) => p.includes(".config") && p.includes("globalStorage") && p.includes("storage.json")))
  assert.deepEqual(clientStoragePaths("freebsd", "/x", {}), [])
})

// 客户端自己的编码：6 字节头 + 32 字节随机 + AES-128-CBC，明文前带 sha512
// 头是选 salt 的标识（十六进制 "746305100000"），salt 本身是那两张表逐字节异或。
const HEADER = Buffer.from("746305100000", "hex")
const A = [82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37]
const B = [31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125]
const SALT = Buffer.from(A.map((x, i) => x ^ B[i]))
function encodeClient(plain) {
  const body = Buffer.from(JSON.stringify(plain), "utf8")
  const digest = createHash("sha512").update(body).digest()
  const random = Buffer.alloc(32, 7)
  const key = createHash("sha512").update(Buffer.concat([createHash("sha512").update(random).digest(), SALT])).digest()
  const c = createCipheriv("aes-128-cbc", key.subarray(0, 16), key.subarray(16, 32))
  return Buffer.concat([HEADER, random, c.update(Buffer.concat([digest, body])), c.final()]).toString("base64")
}

test("clientDecode：解开客户端自己的编码，校验不过就抛", () => {
  const b64 = encodeClient({ userId: "u-9", token: "x" })
  assert.deepEqual(JSON.parse(clientDecode(b64)), { userId: "u-9", token: "x" })
  assert.throws(() => clientDecode(Buffer.alloc(200, 1).toString("base64")), /不是客户端的编码/)
  // 头对但内容被改：sha512 校验拦下来
  const raw = Buffer.from(b64, "base64")
  raw[raw.length - 1] ^= 0xff
  assert.throws(() => clientDecode(raw.toString("base64")))
})

test("clientProfiles：读出每个 profile 登录的 uid 与它唯一的 device_id，坏文件只跳过自己", async () => {
  const root = await mkdtemp(join(tmpdir(), "trae-profiles-"))
  const good = join(root, "Trae CN")
  const bad = join(root, "TRAE SOLO CN")
  const plain = join(root, "trae-cn")
  for (const d of [good, bad, plain]) await mkdir(join(d, "User", "globalStorage"), { recursive: true })
  const write = (dir, doc) => writeFile(join(dir, "User", "globalStorage", "storage.json"), typeof doc === "string" ? doc : JSON.stringify(doc))
  // 一个登录成 u-1 的 profile（明文信封）
  await write(good, { "iCubeAuthInfo://icube-dc:123456789012345": "", "iCubeAuthInfo://icube.cloudide": JSON.stringify({ userId: "u-1" }) })
  // 一个解析不了的文件：不能拦住后面的 profile
  await write(bad, "{not json")
  // 一个编码信封的 profile
  await write(plain, { "iCubeAuthInfo://icube-dc:999888777666555": "", "iCubeAuthInfo://icube.cloudide": encodeClient({ userId: "u-2" }) })

  const saved = ownClient.paths
  ownClient.paths = () => [join(bad, "User", "globalStorage", "storage.json"), join(good, "User", "globalStorage", "storage.json"), join(plain, "User", "globalStorage", "storage.json")]
  try {
    const got = await clientProfiles()
    assert.deepEqual(got, [
      { uid: "u-1", device: "123456789012345" },
      { uid: "u-2", device: "999888777666555" },
    ])
    assert.equal(await clientDevice("u-2"), "999888777666555")
    // 没有这个账号登录的 profile：不能把别人的设备号给它
    assert.equal(await clientDevice("u-3"), undefined)
    assert.equal(await clientDevice(""), undefined)
  } finally {
    ownClient.paths = saved
  }
})

test("clientProfiles：一个文件里有两个 device 键就当认不出（不猜）", async () => {
  const root = await mkdtemp(join(tmpdir(), "trae-two-"))
  await mkdir(join(root, "User", "globalStorage"), { recursive: true })
  await writeFile(
    join(root, "User", "globalStorage", "storage.json"),
    JSON.stringify({
      "iCubeAuthInfo://icube-dc:111111111111111": "",
      "iCubeAuthInfo://icube-dc:222222222222222": "",
      "iCubeAuthInfo://icube.cloudide": JSON.stringify({ userId: "u-1" }),
    }),
  )
  const saved = ownClient.paths
  ownClient.paths = () => [join(root, "User", "globalStorage", "storage.json")]
  try {
    assert.deepEqual(await clientProfiles(), [])
  } finally {
    ownClient.paths = saved
  }
})

test("ugProfileFor：本机客户端登录了同一个账号就用它的设备号，并带上本机系统", async () => {
  const saved = ownClient.paths
  const root = await mkdtemp(join(tmpdir(), "trae-ug-"))
  await mkdir(join(root, "User", "globalStorage"), { recursive: true })
  await writeFile(
    join(root, "User", "globalStorage", "storage.json"),
    JSON.stringify({ "iCubeAuthInfo://icube-dc:555444333222111": "", "iCubeAuthInfo://icube.cloudide": JSON.stringify({ userId: "u-9" }) }),
  )
  ownClient.paths = () => [join(root, "User", "globalStorage", "storage.json")]
  try {
    const p = await ugProfileFor({ uid: "u-9", deviceId: "123456789012345" })
    assert.equal(p.deviceId, "555444333222111", "客户端自己的设备号优先于账号里的 15 位号")
    assert.deepEqual(p.machine, thisMachine())
    // 别的账号：拿不到这个设备号
    const other = await ugProfileFor({ uid: "u-10", deviceId: "" })
    assert.notEqual(other.deviceId, "555444333222111")
    assert.match(other.deviceId, /^\d{15}$/)
  } finally {
    ownClient.paths = saved
  }
})

test("ugProfileFor：没有客户端时用账号自己的 15 位号，其余从 uid 派生", async () => {
  const saved = ownClient.paths
  ownClient.paths = () => []
  try {
    const mine = await ugProfileFor({ uid: "u-1", deviceId: "123456789012345" })
    assert.equal(mine.deviceId, "123456789012345")
    assert.equal(mine.machine, undefined, "不是客户端设备号就不带客户端系统")
    const derived = await ugProfileFor({ uid: "u-1", deviceId: "a".repeat(64) })
    assert.match(derived.deviceId, /^\d{15}$/)
    assert.notEqual(derived.deviceId, "a".repeat(64))
  } finally {
    ownClient.paths = saved
  }
})

test("newDeviceIDs：Trae CN 是 15 位数字 + 64 hex，Global 是 19 位数字 + 32 hex", () => {
  const cn = newDeviceIDs(SITES["trae-cn"])
  assert.match(cn.deviceId, /^\d{15}$/)
  assert.match(cn.machineId, /^[0-9a-f]{64}$/)
  const gl = newDeviceIDs(SITES["trae-global"])
  assert.match(gl.deviceId, /^\d{19}$/)
  assert.match(gl.machineId, /^[0-9a-f]{32}$/)
})

test("chatDevice：CN 旧/异常设备派生稳定的 15/64 设备，Global 不动原账号", () => {
  const old = { uid: "u-1", deviceId: "1234567890123456", machineId: "a".repeat(32) }
  const derived = chatDevice(old, SITES["trae-cn"])
  assert.match(derived.deviceId, /^\d{15}$/)
  assert.match(derived.machineId, /^[0-9a-f]{64}$/)
  assert.deepEqual(chatDevice(old, SITES["trae-cn"]), derived, "同一账号每次派生结果一样")
  assert.equal(old.deviceId, "1234567890123456", "不改存起来的旧登录")
  assert.equal(chatDevice(old, SITES["trae-global"]), old)

  const hex = { uid: "u-2", deviceId: "b".repeat(32), machineId: "c".repeat(32) }
  assert.match(chatDevice(hex, SITES["trae-cn"]).deviceId, /^\d{15}$/)
  assert.match(chatDevice(hex, SITES["trae-cn"]).machineId, /^[0-9a-f]{64}$/)

  const ok = { uid: "u-3", deviceId: "123456789012345", machineId: "d".repeat(64) }
  assert.equal(chatDevice(ok, SITES["trae-cn"]), ok)
})

test("thisMachine：Windows 报 Windows 版本，其他平台报内核版本", () => {
  const w = thisMachine("win32")
  assert.equal(w.type, "windows")
  assert.match(w.os, /^Windows /)
  const l = thisMachine("linux")
  assert.equal(l.type, "linux")
  assert.match(l.os, /^linux /)
  assert.equal(thisMachine("darwin").type, "mac")
})
