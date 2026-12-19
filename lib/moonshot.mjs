// Moonshot (Kimi) 校验工具参数时用的是它自己的 "moonshot flavored json
// schema"，Trae 把 tools 原样交给它，所以 JSON Schema 合法但 Kimi 不收的形态
// 会让整条请求被拒（Trae 回 4027）。上一版插件实测的三种形态在这里重写：
//   - enum / const 没有 type
//   - $ref 与 type 并列
//   - type 与 anyOf 并列

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x)
const MAP_KEYS = ["properties", "$defs", "definitions", "dependentSchemas", "patternProperties"]
const SUB_KEYS = [
  "items",
  "additionalProperties",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "allOf",
  "anyOf",
  "oneOf",
  "prefixItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contentSchema",
]
const ALL_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"]

function eachSchema(node, fn) {
  if (Array.isArray(node)) {
    for (const v of node) eachSchema(v, fn)
    return
  }
  if (!isObj(node)) return
  fn(node)
  for (const k of MAP_KEYS) {
    if (isObj(node[k])) for (const v of Object.values(node[k])) eachSchema(v, fn)
  }
  for (const k of SUB_KEYS) {
    if (k in node) eachSchema(node[k], fn)
  }
}

function refTarget(root, ref) {
  if (typeof ref !== "string" || (ref !== "#" && !ref.startsWith("#/"))) return undefined
  let cur = root
  for (let tok of ref.split("/").slice(1)) {
    tok = tok.replace(/~1/g, "/").replace(/~0/g, "~")
    try {
      tok = decodeURIComponent(tok)
    } catch {}
    if (!isObj(cur) && !Array.isArray(cur)) return undefined
    if (!Object.hasOwn(cur, tok)) return undefined
    cur = cur[tok]
  }
  return cur
}

const hasRefInside = (s) => JSON.stringify(s).includes('"$ref"')

function valueType(v) {
  if (v === null) return "null"
  switch (typeof v) {
    case "string":
      return "string"
    case "boolean":
      return "boolean"
    case "number":
      return Number.isInteger(v) ? "integer" : "number"
  }
  return Array.isArray(v) ? "array" : "object"
}

function enumType(vals) {
  let t
  let hasNull = false
  for (const v of vals) {
    const vt = valueType(v)
    if (vt === "null") {
      hasNull = true
      continue
    }
    if (vt === "array" || vt === "object") return undefined
    if (t === undefined || t === vt) t = vt
    else if ((t === "integer" && vt === "number") || (t === "number" && vt === "integer")) t = "number"
    else return undefined
  }
  if (t === undefined) return undefined
  return hasNull ? [t, "null"] : t
}

function schemaTypes(root, s, depth = 0) {
  if (depth > 16 || !isObj(s)) return undefined
  if ("type" in s) return new Set([].concat(s.type).map(String))
  if ("$ref" in s) {
    const t = refTarget(root, s.$ref)
    return t === undefined ? undefined : schemaTypes(root, t, depth + 1)
  }
  if (Array.isArray(s.enum) || "const" in s) return new Set(("const" in s ? [s.const] : s.enum).map(valueType))
  for (const k of ["oneOf", "anyOf", "allOf"]) {
    if (!Array.isArray(s[k])) continue
    const ts = new Set()
    for (const b of s[k]) {
      const bt = schemaTypes(root, b, depth + 1)
      if (!bt) {
        if (k !== "allOf") return undefined
        continue
      }
      for (const t of bt) ts.add(t)
    }
    if (ts.size) return ts
  }
  const has = (...ks) => ks.some((k) => k in s)
  if (
    has(
      "properties",
      "required",
      "additionalProperties",
      "patternProperties",
      "minProperties",
      "maxProperties",
      "propertyNames",
      "dependentRequired",
      "dependentSchemas",
      "unevaluatedProperties",
    )
  )
    return new Set(["object"])
  if (has("items", "prefixItems", "minItems", "maxItems", "uniqueItems", "contains", "unevaluatedItems")) return new Set(["array"])
  if (has("minLength", "maxLength", "pattern", "format", "contentEncoding", "contentMediaType")) return new Set(["string"])
  if (has("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf")) return new Set(["number"])
  return undefined
}

function typeFor(root, s) {
  if (Array.isArray(s.enum)) return enumType(s.enum)
  if ("const" in s) return enumType([s.const])
  const ts = schemaTypes(root, s)
  if (!ts || !ts.size) return [...ALL_TYPES]
  if (ts.has("integer") && ts.has("number")) ts.delete("integer")
  const names = ALL_TYPES.filter((t) => ts.has(t))
  return names.length === 1 ? names[0] : names
}

const withType = (s, type) => {
  const rest = { ...s }
  delete rest.type
  for (const k of Object.keys(s)) delete s[k]
  Object.assign(s, { type }, rest)
}

// moonshotSchema 就地重写一份工具 parameters，返回是否改动过。
export function moonshotSchema(root) {
  let changed = false
  eachSchema(root, (s) => {
    if ("$ref" in s && "type" in s) {
      const t = refTarget(root, s.$ref)
      if (isObj(t) && !hasRefInside(t)) {
        const own = { ...s }
        delete own.$ref
        for (const k of Object.keys(s)) delete s[k]
        Object.assign(s, structuredClone(t), own)
      } else delete s.type
      changed = true
    }
    if (Array.isArray(s.anyOf) && "type" in s) {
      delete s.type
      changed = true
    }
  })
  eachSchema(root, (s) => {
    if ("type" in s || !(Array.isArray(s.enum) || "const" in s)) return
    const t = enumType(Array.isArray(s.enum) ? s.enum : [s.const])
    if (t !== undefined) {
      withType(s, t)
      changed = true
    }
  })
  eachSchema(root, (s) => {
    if (typeof s.$ref !== "string") return
    const t = refTarget(root, s.$ref)
    if (!isObj(t) || "type" in t || "anyOf" in t || "$ref" in t || !Object.keys(t).length) return
    const typ = typeFor(root, t)
    if (typ !== undefined) {
      withType(t, typ)
      changed = true
    }
  })
  return changed
}

export function isMoonshotModel(...names) {
  return names.some((n) => /kimi|moonshot/i.test(String(n ?? "")))
}
