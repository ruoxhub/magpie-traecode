// 设备域：设备绑定换令牌（DeviceProof）+ 复用本机 Trae CN 客户端的设备号。
//
// 移植自上一版插件（apps/plugins/packages/trae）在真账号上跑出来的两条结论：
//
//	① 换令牌分两种。走 /cloudide/…/ExchangeToken 换出来的 JWT **不带设备**，用它
//	   去 claim 签到，Trae CN 每次都回 9074（「当前参与用户太多」，实测与并发无关）；
//	   走 /trae/api/v3/oauth/ExchangeToken 并用设备 P-256 私钥签一份 DeviceProof，
//	   换出来的 JWT 绑在设备上，签到才被接受。
//	② 本机装了 Trae CN 客户端并登录了同一个账号时，用它自己的 device_id 签到能过，
//	   而插件自己编的设备号会被 9074 拒（同一个账号、同一个令牌、同一秒）。
//
// 所以这里两件事都做：续期先试设备绑定那条路（失败才回落到 /cloudide/…），
// 签到优先用本机客户端的设备号。两者都是「有就用」，没有就退回原路径。
//
// 客户端的 storage.json 只读：只取 device_id 与它登录的 uid，不写、不带走令牌。

import { createDecipheriv, createHash, generateKeyPairSync, randomBytes, randomInt, sign } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir, release, version as osVersion } from "node:os"
import { join, win32 } from "node:path"

const trimSlash = (s) => String(s ?? "").replace(/\/+$/, "")

// digits 生成 n 位纯数字串（首位不为 0，避免当数字读时少一位）。
function digits(n) {
  let s = String(randomInt(1, 10))
  while (s.length < n) s += String(randomInt(0, 10))
  return s
}

// newDeviceIDs 给登录和「导入凭证没带设备」时用：Trae CN 的对话设备是 15 位
// 数字 + 64 位 hex，Global 是 19 位数字 + 32 位 hex。每次请求换设备会被上游丢弃。
export function newDeviceIDs(site) {
  const cn = site?.id === "trae-cn"
  return {
    deviceId: digits(cn ? 15 : 19),
    machineId: randomBytes(cn ? 32 : 16).toString("hex"),
  }
}

// chatDevice 是在 Trae CN 旧设备号（16 位/32 位等非 15 位数字）被 4011 拒后，
// 从账号自身派生的稳定替代设备：15 位数字 + 64 位 hex，不改存起来的登录。
export function chatDevice(a, site) {
  if (site?.id !== "trae-cn") return a
  const id = String(a?.deviceId ?? "")
  let deviceId = id
  if (!/^\d{15}$/.test(id)) {
    if (!id && !a?.uid) return a
    const n = BigInt("0x" + createHash("sha256").update(`trae-cn-device\0${id}\0${a?.uid ?? ""}`).digest("hex").slice(0, 30))
    deviceId = String(100_000_000_000_000n + (n % 900_000_000_000_000n))
  }
  const mid = String(a?.machineId ?? "")
  const machineId = /^[0-9a-f]{64}$/i.test(mid)
    ? mid
    : createHash("sha256").update(`trae-cn-machine\0${mid}\0${a?.uid ?? ""}`).digest("hex")
  if (deviceId === a.deviceId && machineId === a.machineId) return a
  return { ...a, deviceId, machineId }
}

// newDeviceKey 造一对设备密钥：客户端用的是 ECDSA P-256，公钥随续期一起发，
// 私钥签 DeviceProof。老账号没有这对密钥，第一次续期时补上并随账号保存。
export function newDeviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  return {
    devicePublicKey: publicKey.export({ type: "spki", format: "pem" }),
    devicePrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
  }
}

// proofOf 是一次续期的 DeviceProof：把方法、路径、客户端、refresh token、时间戳、
// nonce 各占一行拼起来，用设备私钥签 ECDSA-SHA256，DER 再 base64。
export function proofOf(path, clientId, refresh, privateKey, at = Math.floor(Date.now() / 1000), nonce) {
  const n = nonce ?? createHash("sha256").update(`${at}:${clientId}:${refresh}`).digest("hex").slice(0, 32)
  const text = ["POST", path, clientId, refresh, String(at), n].join("\n")
  return { Signature: sign("sha256", Buffer.from(text), privateKey).toString("base64"), Timestamp: at, Nonce: n }
}

// deviceInfoOf 是续期报给上游的设备：ID、机器码、客户端版本与公钥。
export function deviceInfoOf(a, as, site) {
  return {
    DeviceID: a.deviceId,
    MachineID: a.machineId,
    PlatformCode: as.platform,
    DeviceType: "PC",
    DeviceName: "",
    DeviceModel: "",
    ClientVersion: as.version,
    DevicePublicKey: a.devicePublicKey,
    DeviceBrand: site?.brand ?? "",
    DeviceCPU: "AMD",
    OSInfo: "Windows",
    OSVersion: "10.0.22631",
  }
}

// boundExchange 用设备绑定那条路换一次令牌。
//
// site.deviceExchange.as 是「按哪个客户端身份去换」的候选表，逐个试，都不认才抛
// 最后一个错误。refresh token 不会被花掉（与 /cloudide/… 那条路不同），所以失败
// 之后仍可以用它走回落路径。
export async function boundExchange(a, site, { host = site.hosts.oauth, signal } = {}) {
  const dx = site?.deviceExchange
  if (!dx?.path || !Array.isArray(dx.as) || !dx.as.length) throw new Error("这个站点没有设备绑定续期")
  const d = a.devicePrivateKey && a.devicePublicKey ? a : { ...a, ...newDeviceKey() }
  let last
  for (const as of dx.as) {
    let res
    try {
      res = await fetch(`${trimSlash(host)}${dx.path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(a.access ? { Authorization: `Cloud-IDE-JWT ${a.access}` } : {}),
        },
        body: JSON.stringify({
          ClientID: as.clientId,
          ClientSecret: "",
          RefreshToken: a.refresh,
          DeviceInfo: deviceInfoOf(d, as, site),
          DeviceProof: proofOf(dx.path, as.clientId, a.refresh, d.devicePrivateKey),
          IDEVersion: as.version,
        }),
        signal: signal ?? AbortSignal.timeout(20000),
      })
    } catch (e) {
      last = new Error(`${site.name} 设备绑定续期失败：${e?.message ?? String(e)}`)
      continue
    }
    const text = await res.text()
    let env = {}
    try {
      env = JSON.parse(text)
    } catch {
      env = {}
    }
    const r = env.Result ?? env.result ?? {}
    const token = r.Token ?? r.token ?? ""
    if (res.ok && token) {
      return {
        access: token,
        refresh: r.RefreshToken ?? r.refreshToken ?? a.refresh,
        expires: expiresOf(r.TokenExpireAt ?? r.tokenExpireAt),
        devicePublicKey: d.devicePublicKey,
        devicePrivateKey: d.devicePrivateKey,
        bound: true,
      }
    }
    last = new Error(`${site.name} 设备绑定续期失败：HTTP ${res.status} ${text.trim().slice(0, 160)}`.trim())
  }
  throw last
}

// expiresOf 把上游的到期时间读成毫秒：秒、毫秒都认，读不出返回 0。
function expiresOf(v) {
  const n = Number(v) || 0
  if (n <= 0) return 0
  const ms = n > 1e12 ? n : n * 1000
  return ms
}

// ---- 本机 Trae CN 客户端 ---------------------------------------------------------

// 客户端把设备与登录写在 storage.json 的两类键里。
const DC_KEY = "iCubeAuthInfo://icube-dc:"
const AUTH_KEY = "iCubeAuthInfo://icube.cloudide"

// CLIENT_PROFILES 是 Trae CN 客户端的 profile 目录名：IDE 自己的、TRAE SOLO CN 的
// （同一个区、登录自己的账号）。用 --user-data-dir 另起的不在这里，也不猜。
const CLIENT_PROFILES = ["Trae CN", "TRAE SOLO CN", "trae-cn"]

// clientStoragePaths 列出本机可能存在的 storage.json，按探测顺序。
export function clientStoragePaths(platform, home, env = {}) {
  const file = (root, name, j = join) => j(root, name, "User", "globalStorage", "storage.json")
  if (platform === "darwin") {
    return CLIENT_PROFILES.filter((n) => n !== "trae-cn").map((n) => file(join(home, "Library", "Application Support"), n))
  }
  if (platform === "win32") {
    // 两个根常常是同一个目录（APPDATA 与 home 下的 AppData\Roaming），按系统自己的
    // 写法去重，免得同一个文件读两遍
    const spell = (r) => String(r ?? "").replace(/[\\/]+/g, "\\").replace(/\\+$/, "").toLowerCase()
    const roots = []
    for (const r of [env.APPDATA, win32.join(home, "AppData", "Roaming")]) {
      if (!r) continue
      if (roots.some((was) => spell(was) === spell(r))) continue
      roots.push(r)
    }
    return roots.flatMap((r) => CLIENT_PROFILES.map((n) => file(r, n, win32.join)))
  }
  if (platform === "linux") return CLIENT_PROFILES.map((n) => file(env.XDG_CONFIG_HOME || join(home, ".config"), n))
  return []
}

// ownClient.paths 是本机候选路径；测试会替换它。
export const ownClient = {
  paths: () => clientStoragePaths(process.platform, homedir(), process.env),
}

// clientProfiles 读出本机能认的 profile：每个登录的 uid 与它唯一的 device_id。
// 文件不存在、读不出、解析不了、device 不唯一、登录解不开，都跳过这一个，
// 不影响后面的 profile（以前是第一个文件决定所有账号）。
export async function clientProfiles() {
  const out = []
  for (const p of ownClient.paths()) {
    let text
    try {
      text = await readFile(p, "utf8")
    } catch {
      continue // 本机没装
    }
    let doc
    try {
      doc = JSON.parse(text)
    } catch {
      continue // 认不出的文件：下一个 profile 可能认得出
    }
    try {
      const ids = Object.keys(doc ?? {})
        .filter((k) => k.startsWith(DC_KEY))
        .map((k) => k.slice(DC_KEY.length))
      if (ids.length !== 1 || !/^\d{8,20}$/.test(ids[0])) continue
      const who = clientAuth(doc[AUTH_KEY])?.userId
      if (who != null && String(who) !== "") out.push({ uid: String(who), device: ids[0] })
    } catch {
      continue // 解不开的登录：下一个 profile 可能解得出
    }
  }
  return out
}

// clientDevice 是本机某个登录成 uid 的 Trae CN profile 的 device_id，没有就 undefined。
// 只读：只取这个 id，客户端的令牌读过就算了，不写、不带走、不用。
export async function clientDevice(uid) {
  if (!uid) return undefined
  return (await clientProfiles()).find((p) => String(p.uid) === String(uid))?.device
}

// clientAuth 读客户端的登录信封：存的可能是明文 JSON，也可能是它自己的编码。
function clientAuth(v) {
  if (typeof v !== "string" || !v.trim()) return undefined
  const t = v.trim()
  return JSON.parse(t.startsWith("{") ? t : clientDecode(t))
}

// 客户端固定 AES-128-CBC 编码用的两个 salt（按 6 字节头区分）。
const xorOf = (a, b) => Buffer.from(a.map((x, i) => x ^ b[i]))
const CODEC = {
  "746305100000": xorOf(
    [82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37],
    [31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125],
  ),
  "123920200203": xorOf(
    [191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176, 135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156, 51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6, 18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209],
    [246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145, 50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106, 175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154, 86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170],
  ),
}

// clientDecode 解开客户端的编码：6 字节头选 salt，32 字节随机数，然后
// AES-128-CBC，密钥是 sha512(sha512(random) + salt)；明文开头带自己的 sha512 校验。
export function clientDecode(b64) {
  const buf = Buffer.from(b64, "base64")
  const salt = CODEC[buf.subarray(0, 6).toString("hex")]
  if (!salt || buf.length <= 102) throw new Error("不是客户端的编码")
  const key = createHash("sha512").update(Buffer.concat([createHash("sha512").update(buf.subarray(6, 38)).digest(), salt])).digest()
  const d = createDecipheriv("aes-128-cbc", key.subarray(0, 16), key.subarray(16, 32))
  const out = Buffer.concat([d.update(buf.subarray(38)), d.final()])
  const body = out.subarray(64)
  if (out.length < 64 || !createHash("sha512").update(body).digest().equals(out.subarray(0, 64))) throw new Error("客户端的值校验不过")
  return body.toString("utf8")
}

// thisMachine 是本机在客户端眼里的样子：类型 + 系统版本。用了本机客户端的设备号时，
// 这两个头要跟着它一起报，否则设备号与系统对不上。
export function thisMachine(platform = process.platform) {
  if (platform === "win32") {
    let v = ""
    try {
      v = osVersion()
    } catch {
      // 读不到就用内核版本
    }
    return { type: "windows", os: /^Windows \d/.test(v) ? v : `Windows ${release()}` }
  }
  return { type: platform === "darwin" ? "mac" : platform, os: `${platform === "darwin" ? "macOS" : platform} ${release()}` }
}
