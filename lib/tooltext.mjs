// 工具调用的文本形态解析：模型把调用写成文本时，把它读成结构化 tool_calls。
//
// 移植自上一版插件（apps/plugins/packages/trae）的真机实测实现。上游的
// llm_utils_chat 一般给结构化 tool_calls，但模型（尤其 GLM、DeepSeek、Kimi、
// MiMo）经常把调用写进正文：
//
//	<tool_call>{"name":"bash","arguments":{…}}</tool_call>        通用形态
//	<tool_call>bash<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>   GLM 模板
//	<｜DSML｜invoke name="bash"><｜DSML｜parameter …>            DeepSeek
//	<function_calls><invoke name="…"><parameter name="k">v       Anthropic / Qwen
//	{"tool_calls":[{"function":{…}}]}                             OpenAI 自己的线格式写成文本
//	{"name":"bash","arguments":{…}}                              裸对象
//
// 规则：只在「原生 tool_calls 缺失」时才用（见 sse.mjs 的调用方）；代码块/行内
// 代码里的标签是散文，不算调用；一个读不出来的块不当正文发出去（它会让客户端
// 把半个调用当答案），而是让这一轮以错误结束，好让网关重试。
//
// 为什么这层值上千行：模型写错的形态太多（引号没转义、控制字符直接写进字符串、
// GLM 在 JSON 后面留下多余的 } / " / >、DeepSeek 把名字写成 JSON 再跟参数、
// 上游服务把整段调用塞进 name 字段）。这里的做法是逐个形态给一个解析器，并且
// 每个解析器都「宁可当正文也不猜错调用」。
// TextTools splits the model's text into what the agent sees and the tool
// calls it wrote as blocks, holding back the start of a block until it
// is whole. A block is ours (<tool_call>{…}</tool_call>), its JSON taken
// once whole even when DeepSeek closes it with its own tags in place of
// </tool_call>, or DeepSeek's (<｜DSML｜invoke name="…">, magpie#823); the
// tags left around a call are dropped.
//
// GLM writes a call as its own template has it, <tool_call>name
// <arg_key>k</arg_key><arg_value>v</arg_value></tool_call>, which is read
// too; and a {"reasoning_content": …} object in the text is the model's
// reasoning, not its answer (歧路亡羊 on magpie's Discord).

import { randomBytes } from "node:crypto"

// OPEN / CLOSE 是通用形态的标签（参考实现里这两个常量在另一处定义）
export const OPEN = "<tool_call>"
export const CLOSE = "</tool_call>"

// callId 给文本形态读出来的调用一个 id（原生调用有上游给的 id，这里只能自己编）
let callSeq = 0
const callId = () => "call_" + randomBytes(12).toString("hex") + (callSeq++).toString(36)

export class TextTools {
  constructor(tools = []) {
    this.buf = ""
    this.after = false
    this.tools = tools
    this.sent = "" // the text given out so far, to tell a block in code from a call
    this.bad = new Set() // where the waiting block's JSON was tried and not read, not tried again
    this.mark = 0 // where in sent the text after the last call starts
  }
  push(s, end = false) {
    this.buf += s
    let text = ""
    let reasoning = ""
    const calls = []
    for (;;) {
      if (this.after) {
        const m = this.buf.match(LEFTOVER)
        if (m) this.buf = this.buf.slice(m[0].length)
        if (!this.buf || (!end && MARKS.some((k) => k.startsWith(this.buf)))) break
        // a tag cut short at the end (</), after the others: dropped too
        if (end && this.buf.length > 1 && MARKS.some((k) => k.startsWith(this.buf.trimEnd()))) {
          this.buf = ""
          break
        }
        this.after = false
      }
      const om = this.buf.match(OPEN_AT)
      const i = om ? om.index : -1
      const d = this.buf.search(DSML_AT)
      const r = this.buf.search(REASON_AT)
      const sm = this.buf.match(STRAY_AT)
      const s = sm ? sm.index : -1
      const x = this.buf.search(XML_AT)
      const j = jsonCallAt(this.buf, this.sent + text)
      if (j >= 0 && [i, d, r, x, s].every((y) => y < 0 || j < y)) {
        // OpenAI's own wire shape written as text, {"tool_calls":[{…}]} on
        // a line of its own (plugins#1114): whole and readable, its calls;
        // cut short, a failure; in code or not readable, text
        const head = this.buf.slice(0, j)
        const brace = this.buf.indexOf("{", j)
        const o = quoted(this.sent + text + head) ? -2 : objectEnd(this.buf, brace)
        if (o === -1 && !end) {
          text += head
          this.buf = this.buf.slice(j)
          break
        }
        if (o === -1) {
          this.buf = ""
          text += head
          this.sent += text
          return { text, calls, reasoning, error: CUT_SHORT }
        }
        const got = o > 0 ? jsonCalls(this.buf.slice(brace, o)) : null
        if (!got) {
          text += this.buf.slice(0, brace + 1)
          this.buf = this.buf.slice(brace + 1)
          continue
        }
        text += head
        calls.push(...got)
        this.mark = this.sent.length + text.length
        this.buf = this.buf.slice(o)
        this.after = true
        continue
      }
      if (s >= 0 && [i, d, r, x].every((y) => y < 0 || s < y)) {
        // a close with no call open, with what GLM left before it
        // (}}</tool_call>, magpie#1945): not the answer, dropped; in code,
        // shown
        const head = this.buf.slice(0, s)
        // only a tail: a close with nothing before it since the last call
        // (or the start), or with GLM's braces, quotes or > right before
        // it; a close a sentence names in passing stays
        const tail = /^[}\]"'>]/.test(sm[0]) || !(this.sent + text + head).slice(this.mark).trim()
        if (!tail || quoted(this.sent + text + head)) {
          text += this.buf.slice(0, s + sm[0].length)
          this.buf = this.buf.slice(s + sm[0].length)
          continue
        }
        text += head
        this.buf = this.buf.slice(s + sm[0].length)
        this.after = true
        continue
      }
      if (r >= 0 && (i < 0 || r < i) && (d < 0 || r < d) && (x < 0 || r < x)) {
        const o = objectEnd(this.buf, r)
        if (o === -1 && !end) {
          // not whole yet: held, the text before it sent
          text += this.buf.slice(0, r)
          this.buf = this.buf.slice(r)
          break
        }
        const v = o > 0 ? looseJSON(this.buf.slice(r, o)) : null
        if (v && typeof v.reasoning_content === "string") {
          text += this.buf.slice(0, r)
          reasoning += v.reasoning_content
          this.buf = this.buf.slice(o)
          continue
        }
        // not one after all: text, and what follows read on
        text += this.buf.slice(0, r + 1)
        this.buf = this.buf.slice(r + 1)
        continue
      }
      if (i < 0 && d < 0 && x < 0) break
      if (x >= 0 && (i < 0 || x < i) && (d < 0 || x < d)) {
        // Anthropic's <function_calls><invoke name="…"> or Qwen's
        // <function=…>, as Kimi and MiMo write a call (01huadalang on
        // magpie's Discord, dsh): a call only for a tool the request
        // declared, and never in a code fence or backticks
        const head = this.buf.slice(0, x)
        const at = this.buf.slice(x)
        const opener = at.match(/^<[^<>]*>?/)[0]
        if (quoted(this.sent + text + head)) {
          text += head + opener
          this.buf = at.slice(opener.length)
          continue
        }
        const b = this.xmlCall(at, end)
        if (b.wait) break
        if (b.text) {
          text += head + opener
          this.buf = at.slice(opener.length)
          continue
        }
        text += head
        if (b.error) {
          this.buf = ""
          this.sent += text
          return { text, calls, reasoning, error: b.error }
        }
        calls.push(b.call)
        this.mark = this.sent.length + text.length
        this.buf = b.rest
        this.after = true
        continue
      }
      if (d >= 0 && (i < 0 || d < i)) {
        text += this.buf.slice(0, d)
        this.buf = this.buf.slice(d)
        const tag = this.buf.match(DSML_TAG)
        if (!tag) {
          // a tag not closed yet; at the end, or with another tag after it,
          // a stray one dropped
          const next = this.buf.indexOf("<", 1)
          if (next < 0 && !end) break
          this.buf = next < 0 ? "" : this.buf.slice(next)
          continue
        }
        const inv = tag[0].match(DSML_INVOKE)
        if (!inv) {
          // function_calls, a parameter's close, any other tag: dropped,
          // with the blanks after it
          this.buf = this.buf.slice(tag[0].length)
          this.after = true
          continue
        }
        const body = this.buf.slice(tag[0].length)
        const c = body.match(DSML_CLOSE)
        const n = body.search(DSML_INVOKE_AT)
        let stop = c ? c.index : n >= 0 ? n : -1
        if (n >= 0 && n < stop) stop = n
        if (stop < 0) {
          if (!end) break
          stop = body.length
        }
        calls.push({ name: inv[1], arguments: dsmlArgs(body.slice(0, stop)) })
        this.mark = this.sent.length + text.length
        this.buf = body.slice(c && c.index === stop ? stop + c[0].length : stop)
        this.after = true
        continue
      }
      const head = this.buf.slice(0, i)
      const body = this.buf.slice(i + om[0].length)
      if (quoted(this.sent + text + head)) {
        // a <tool_call> in backticks or a code fence is prose about one
        text += head + om[0]
        this.buf = body
        continue
      }
      const named = om[1]?.match(/\bname\s*=\s*"([^"]+)"/)?.[1]
      const inner = body.trimStart()
      if (!named && (inner.startsWith("<") || (end && !inner))) {
        // no JSON in it: DeepSeek's own invoke, or only the closes of one
        // (magpie#823 again); the opener is dropped and what follows read
        // as it is
        text += head
        this.buf = inner
        this.after = true
        continue
      }
      const b = this.block(body, named, end)
      if (b.wait) break
      this.bad.clear()
      if (b.text) {
        // not a call: the opener is text, and what follows read on
        text += head + om[0]
        this.buf = body
        continue
      }
      text += head
      if (b.error) {
        // a call that can't be read is not the answer (plugins#38): the
        // turn ends as a failure, so the gateway can try it again
        this.buf = ""
        this.sent += text
        return { text, calls, reasoning, error: b.error }
      }
      calls.push(b.call)
      this.mark = this.sent.length + text.length
      this.buf = b.rest
      this.after = true
    }
    if (end) {
      // an opener the stream ended inside (<tool_call name): a call cut
      // short, not the answer (plugins#38)
      const h = this.buf.search(OPEN_HOLD)
      if (h >= 0 && !quoted(this.sent + text + this.buf.slice(0, h))) {
        text += this.buf.slice(0, h)
        this.buf = ""
        this.sent += text
        return { text, calls, reasoning, error: CUT_SHORT }
      }
      text += this.buf
      this.buf = ""
    } else {
      // keep back an opened block, or what may be the start of one
      const at = [this.buf.search(OPEN_AT), this.buf.search(OPEN_HOLD), this.buf.search(DSML_AT), this.buf.search(REASON_AT), this.buf.search(XML_AT), this.buf.search(XML_HOLD), jsonCallAt(this.buf, this.sent + text), jsonHoldAt(this.buf, this.sent + text)].filter((x) => x >= 0)
      let keep = at.length ? this.buf.length - Math.min(...at) : 0
      if (!keep) for (let k = Math.min(MARK_MAX - 1, this.buf.length); k > 0; k--) if (MARKS.some((m) => m.startsWith(this.buf.slice(-k)))) { keep = k; break }
      // and braces, brackets, quotes or a > a close may still come after
      const sh = this.buf.slice(0, this.buf.length - keep).match(STRAY_HOLD)
      if (sh) keep = this.buf.length - sh.index
      text += this.buf.slice(0, this.buf.length - keep)
      this.buf = this.buf.slice(this.buf.length - keep)
    }
    this.sent += text
    return { text, calls, reasoning }
  }

  // xmlCall reads a call written in Anthropic's tags (<function_calls>
  // around one or more <invoke name="…"><parameter name="k">v</parameter>
  // </invoke>) or Qwen's (<function=…><parameter=k>v</parameter>
  // </function>), s starting at its first tag: {call, rest}, {wait}
  // while it may still become one, {text} when it is no call (a tool the
  // request didn't declare, a tag named in prose), {error} for one cut
  // short. Each invoke is a call of its own; the tags between them are
  // dropped as the leftovers of one.
  xmlCall(s, end) {
    const w = s.match(/^<(?:antml:)?function_calls>/)
    if (w) {
      const rest = s.slice(w[0].length).replace(/^\s+/, "")
      if (!end && (!rest || XML_STARTS.some((k) => k.startsWith(rest)))) return { wait: true }
      return this.xmlInvoke(rest, end)
    }
    return this.xmlInvoke(s, end)
  }

  xmlInvoke(s, end) {
    let m = s.match(/^<(?:antml:)?invoke\s+name\s*=\s*"([^"<>]+)"\s*>/)
    let closeRe = /<\/(?:antml:)?invoke\s*>/
    if (!m) {
      m = s.match(/^<function=([^\s<>]+?)\s*>/)
      closeRe = /<\/function\s*>/
    }
    if (!m) {
      // an opener still being written
      if (!end && (XML_STARTS.some((k) => k.startsWith(s)) || /^<(?:antml:)?(?:invoke\s|function=)[^<>]{0,300}$/.test(s))) return { wait: true }
      return { text: true }
    }
    const declared = this.tools.map((t) => (t.function ?? t)?.name).filter(Boolean)
    const name = toolNamed(m[1].trim(), this.tools)
    if (!declared.includes(name)) return { text: true }
    const body = s.slice(m[0].length)
    const c = body.match(closeRe)
    const n = body.search(XML_NEXT)
    let stop = c ? c.index : -1
    if (n >= 0 && (stop < 0 || n < stop)) stop = n
    if (stop < 0) {
      if (!end) return { wait: true }
      stop = body.length
    }
    const whole = !!c && c.index === stop
    const region = body.slice(0, stop).replace(/<(\/?)antml:parameter\b/g, "<$1parameter")
    const p = paramArgs(region, name, this.tools)
    if (!whole && !p.closed) {
      // no parameter and no close: a tag named in passing; a parameter
      // left open: the call cut short (plugins#38)
      if (!/<parameter\b/.test(region)) return { text: true }
      return { error: CUT_SHORT }
    }
    return { call: { name, arguments: JSON.stringify(p.args) }, rest: whole ? body.slice(stop + c[0].length) : body.slice(stop) }
  }

  // block reads what follows a <tool_call> opener: {call, rest} for a
  // call, {wait} while it may still become one, {text} when it is no call
  // at all, {error} for one that can't be read: cut short, or not JSON
  // even as models get it wrong (plugins#38). named is the name an opener
  // gave as <tool_call name="…">.
  block(body, named, end) {
    if (!end && !body.trim()) return { wait: true }
    const [close, closeLen] = closeAt(body)
    if (named) {
      if (close < 0 && !end) return { wait: true }
      const region = close >= 0 ? body.slice(0, close) : body
      const rest = close >= 0 ? body.slice(close + closeLen) : ""
      if (region.trimStart().startsWith("{")) {
        const v = repairedJSON(region.trim())
        if (!v) return { error: close >= 0 ? UNREADABLE : CUT_SHORT }
        return { call: v.name ? { name: String(v.name), arguments: callArgs(v) } : { name: named, arguments: JSON.stringify(v) }, rest }
      }
      if (region.includes("<arg_key>")) {
        const w = glmCall(named + region, this.tools)
        return w ? { call: { name: w.name, arguments: callArgs(w) }, rest } : { error: close >= 0 ? UNREADABLE : CUT_SHORT }
      }
      const p = paramArgs(region, named, this.tools)
      // cut short at the end: whole only when each parameter was closed
      if (close < 0 && !p.closed) return { error: CUT_SHORT }
      return { call: { name: named, arguments: JSON.stringify(p.args) }, rest }
    }
    if (body.trimStart().startsWith("{")) {
      const ph = body.match(PARAM_HEAD)
      if (ph) {
        // DeepSeek's half-and-half: the name as JSON, then its parameters
        // (magpie#917)
        if (close < 0 && !end) return { wait: true }
        const region = body.slice(ph[0].length, close >= 0 ? close : body.length)
        const p = paramArgs(region, ph[1], this.tools)
        if (close < 0 && !p.closed) return { error: CUT_SHORT }
        return { call: { name: ph[1], arguments: JSON.stringify(p.args) }, rest: close >= 0 ? body.slice(close + closeLen) : "" }
      }
      const o = objectEnd(body, 0)
      if (o > 0 && !this.bad.has(":" + o)) {
        const v = callJSON(body.slice(0, o))
        // a name alone may have its parameters still to come
        if (v && !end && Object.keys(v).length === 1 && "<parameter".startsWith(body.slice(o).replace(/^\s*>?\s*/, ""))) return { wait: true }
        if (v) {
          // what follows the object up to the close: GLM leaves braces,
          // brackets, quotes or a > of its own there (}}</tool_call>,
          // "></tool_call>, magpie#1945), dropped with the close; held
          // while only those have come
          const tail = body.slice(o)
          const junk = tail.match(TAIL_JUNK)[0]
          const next = tail.slice(junk.length)
          const call = { name: String(v.name), arguments: callArgs(v) }
          if (!end && (!next || ["</tool_call>", "</toolcall>"].some((k) => k.startsWith(next)))) return { wait: true }
          const [c, n] = closeAt(next)
          if (c === 0) return { call, rest: next.slice(n) }
          // after blanks alone, or with no close to come: the call, and
          // what follows read on as before. Other text before the close
          // right after the object means the object ended early, at a
          // quote inside a string left unescaped: that cut is wrong (a
          // heredoc's command cut short, magpie#1945), so it is read up to
          // the close below, or not at all
          if (!/\S/.test(junk) && !/^[^\s<]/.test(next)) return { call, rest: tail }
          if (close < 0 && end) return { call, rest: tail }
        } else this.bad.add(":" + o)
      }
      // not whole, or not JSON as it stands: read up to a close (a file's
      // content may hold one), or at the end all of it
      for (let [j, n] = [close, closeLen]; j >= 0; [j, n] = closeAt(body, j + 1)) {
        if (this.bad.has("<" + j)) continue
        const v = callJSON(body.slice(0, j))
        if (v) return { call: { name: String(v.name), arguments: callArgs(v) }, rest: body.slice(j + n) }
        this.bad.add("<" + j)
      }
      if (!end) return { wait: true }
      const v = callJSON(body)
      if (v) return { call: { name: String(v.name), arguments: callArgs(v) }, rest: "" }
      return { error: close >= 0 ? UNREADABLE : CUT_SHORT }
    }
    // GLM's own (a name, then <arg_key>/<arg_value> pairs), or text
    if (!/^\s*[\w.:-]{1,128}\s*(?:<|$)/.test(body)) return { text: true }
    if (close < 0 && !end) return { wait: true }
    const region = close >= 0 ? body.slice(0, close) : body
    const w = glmCall(region, this.tools)
    // GLM's call, cut short at the end, is still the call
    if (w) return { call: { name: w.name, arguments: callArgs(w) }, rest: close >= 0 ? body.slice(close + closeLen) : "" }
    if (/^\s*[\w.:-]{1,128}\s*<arg_key>/.test(body)) return { error: close >= 0 ? UNREADABLE : CUT_SHORT }
    return { text: true }
  }
}

// A {"tool_calls":[{ at a line's start (plugins#1114); before refers to
// what came before buf, the start of a line only after a line break or
// blanks.
const JSON_CALL_AT = /(^|\n)[ \t]*\{\s*"tool_calls"\s*:\s*\[\s*\{/g
const JSON_CALL_KEY = '{"tool_calls":[{'
const atLineStart = (before) => !/\S/.test(before.slice(before.lastIndexOf("\n") + 1))


// jsonCallAt is where in buf the line holding such an object starts, or -1
function jsonCallAt(buf, before) {
  for (const m of buf.matchAll(JSON_CALL_AT)) {
    const at = m.index + m[1].length
    if (at > 0 || atLineStart(before)) return at
  }
  return -1
}

// jsonHoldAt is where buf's last line starts when it may still grow into
// one (its indent alone too), or -1
function jsonHoldAt(buf, before) {
  const k = buf.lastIndexOf("\n") + 1
  if (k === 0 && !atLineStart(before)) return -1
  const line = buf.slice(k)
  return line && JSON_CALL_KEY.startsWith(line.replace(/\s+/g, "")) ? k : -1
}

// jsonCalls reads such an object's calls: {"name","arguments"} entries or
// OpenAI's {"type":"function","function":{…}}; null when there are none or
// one has no name
function jsonCalls(s) {
  const list = looseJSON(s)?.tool_calls
  if (!Array.isArray(list) || !list.length) return null
  const out = []
  for (const e of list) {
    const f = e?.function ?? e
    if (!f || typeof f.name !== "string" || !f.name) return null
    out.push({ name: f.name, arguments: callArgs(f) })
  }
  return out
}

export const CUT_SHORT = "the model's tool call, written as text, was cut short; it is not sent on as the answer"
export const UNREADABLE = "the model's tool call, written as text, can't be read; it is not sent on as the answer"

// an opener: <tool_call>, one with attributes (<tool_call name="bash">),
// or <tool_call right before its JSON; and one still being written. GLM
// also writes it without the underscore, <toolcall> (plugins#38)
const OPEN_AT = /<tool_?call(?:(\s[^<>{}]*)?>|(?=\s*\{))/
const OPEN_HOLD = /<tool_?call(?:\s[^<>{}\n]{0,200})?$/
// what GLM leaves between a call's JSON and its close: blanks, closing
// braces and brackets, quotes, a > (magpie#1945)
const TAIL_JUNK = /^[\s}\]"'>]*/
// a close with no call open, and that leftover before it: the tail of a
// call Trae's service read itself, or of one already read (magpie#1945)
const STRAY_AT = /[}\]"'>]*\s*<\/tool_?calls?>/
// the end of text that may be such a tail still being written
const STRAY_HOLD = /[}\]"'>][\s}\]"'>]*$/
// closeAt is where the next close is from i, </tool_call> or </toolcall>,
// and its length: [-1, 0] when there is none
function closeAt(s, i = 0) {
  const re = /<\/tool_?call>/g
  re.lastIndex = i
  const m = re.exec(s)
  return m ? [m.index, m[0].length] : [-1, 0]
}
// DeepSeek's half-and-half call: {"name":"x"} (or its brace or > left
// out), then <parameter name="k">v</parameter> or Qwen's <parameter=k>
const PARAM_HEAD = /^\s*\{\s*"name"\s*:\s*"([^"]+)"\s*\}?\s*>?\s*(?=<parameter\b)/
const PARAM_OPEN = /<parameter(?:\s+name\s*=\s*"([^"]+)"|=([^\s>]+))\s*>/g

// quoted says text ends inside a code fence or inline code: what comes
// next is shown, not done
function quoted(text) {
  if ((text.match(/```/g)?.length ?? 0) % 2) return true
  const line = text.slice(text.lastIndexOf("\n") + 1).replace(/```/g, "")
  return (line.match(/`/g)?.length ?? 0) % 2 === 1
}

// paramArgs reads <parameter name="k">v</parameter> (or <parameter=k>)
// arguments; a value runs to its close, the next parameter or the end. A
// value is its text where the tool's schema says string (or it isn't
// JSON), else its JSON. closed says each one had its close.
function paramArgs(s, name, tools = []) {
  const props = (tools.find((t) => (t.function ?? t)?.name === name)?.function ?? {}).parameters?.properties ?? {}
  const opens = [...s.matchAll(PARAM_OPEN)]
  const args = {}
  let closed = opens.length > 0
  opens.forEach((m, k) => {
    const from = m.index + m[0].length
    const to = k + 1 < opens.length ? opens[k + 1].index : s.length
    let v = s.slice(from, to)
    const c = v.indexOf("</parameter>")
    if (c >= 0) v = v.slice(0, c)
    else closed = false
    v = v.replace(/^\r?\n|\r?\n$/g, "")
    const key = m[1] ?? m[2]
    if (props[key]?.type === "string") {
      args[key] = v
      return
    }
    try {
      args[key] = JSON.parse(v.trim())
    } catch {
      args[key] = v
    }
  })
  return { args, closed }
}

// callJSON is a block's call ({name, …}) as a model may get its JSON
// wrong, null when it isn't one even so
function callJSON(s) {
  const v = repairedJSON(s)
  return v && typeof v.name === "string" && v.name ? v : null
}

// repairedJSON reads a JSON object as looseJSON does, and else as models
// get it wrong (plugins#38): every quote escaped ({\"name\":…}), a
// backslash that escapes nothing JSON knows (\_ \| C:\Users in a file's
// content), or quotes inside a string left unescaped ("官方" in a write's
// content)
export function repairedJSON(s) {
  const v = looseJSON(s)
  if (v) return v
  const t = escapeRaw(s)
  const tries = []
  if (/^\s*\{\s*\\"/.test(s)) {
    try {
      const u = JSON.parse('"' + s.trim().replace(/[\n\r\t]/g, (c) => (c === "\n" ? "\\n" : c === "\r" ? "\\r" : "\\t")) + '"')
      tries.push(u, escapeRaw(u))
    } catch {}
    tries.push(s.replace(/\\"/g, '"'))
  }
  tries.push(fixEscapes(t), quoteFix(fixEscapes(t)))
  for (const x of tries) {
    try {
      const v = JSON.parse(x)
      if (v && typeof v === "object" && !Array.isArray(v)) return v
    } catch {}
  }
  return null
}

// fixEscapes makes a backslash that escapes nothing JSON knows a backslash
// of its own (\' is the quote it meant)
function fixEscapes(s) {
  return s.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])|\\'|\\/g, (m, ok) => (ok ? m : m === "\\'" ? "'" : "\\\\"))
}

// quoteFix escapes the quotes inside strings a model left unescaped: a
// quote ends a key only before its colon, and a value only before what
// may follow the last of one (closing braces or brackets, then the end or
// a comma and the next key or value)
function quoteFix(s) {
  let out = ""
  const stack = []
  let key = false
  for (let i = 0; i < s.length; ) {
    const ch = s[i]
    if (ch !== '"') {
      if (ch === "{") {
        stack.push("{")
        key = true
      } else if (ch === "[") stack.push("[")
      else if (ch === "}" || ch === "]") stack.pop()
      else if (ch === ",") key = stack.at(-1) === "{"
      else if (ch === ":") key = false
      out += ch
      i++
      continue
    }
    const isKey = key && stack.at(-1) === "{"
    const inArray = stack.at(-1) === "["
    out += ch
    i++
    for (; i < s.length; i++) {
      const c = s[i]
      if (c === "\\") {
        out += c + (s[i + 1] ?? "")
        i++
        continue
      }
      if (c !== '"') {
        out += c
        continue
      }
      const after = s.slice(i + 1)
      const ends = isKey ? /^\s*:/.test(after) : (inArray ? /^\s*(?:[}\]]\s*)*(?:$|,\s*["{[\d\-tfn])/ : /^\s*(?:[}\]]\s*)*(?:$|,\s*")/).test(after)
      if (ends) {
        out += c
        i++
        break
      }
      out += '\\"'
    }
    key = false
  }
  return out
}

// GLM's call template: the tool's name, then each argument as
// <arg_key>k</arg_key><arg_value>v</arg_value>
const GLM_ARG = /<arg_key>\s*([\s\S]*?)\s*<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g

// glmCall is a call GLM wrote in its template ({name, arguments}), null
// when s isn't one. A value is its text where the tool's schema says
// string (or the text isn't JSON), else its JSON, as GLM's template writes
// a value that isn't a string. A name alone is a call only to a tool the
// request has.
export function glmCall(s, tools = []) {
  s = String(s ?? "").replace(/<\/tool_?call>\s*$/, "")
  const k = s.indexOf("<arg_key>")
  const name = (k < 0 ? s : s.slice(0, k)).trim()
  if (!/^[\w.:-]{1,128}$/.test(name)) return null
  if (k < 0 && !tools.some((t) => (t.function ?? t)?.name === name)) return null
  const props = (tools.find((t) => (t.function ?? t)?.name === name)?.function ?? {}).parameters?.properties ?? {}
  const args = {}
  for (const m of s.matchAll(GLM_ARG)) {
    const raw = m[2]
    if (props[m[1]]?.type === "string") {
      args[m[1]] = raw
      continue
    }
    try {
      args[m[1]] = JSON.parse(raw.trim())
    } catch {
      args[m[1]] = raw
    }
  }
  if (k >= 0 && !Object.keys(args).length) return null
  return { name, arguments: args }
}

// Trae reads a model's call for it and hands a call it could not read on as
// the native call: the wrapper the client's prompt asked for, with GLM's own
// template tags where the model wrote them and a field's close left behind
// (``{"name":"bash","arguments":{"command</arg_key><arg_value>ls</arg_value>``).
// The name then holds the call the model meant, and the call's own arguments
// The name then holds the call the model meant, and the call's own arguments
// — where the model wrote them — hold the rest of it.
const NAMECALL = /^\s*\{\s*"name"\s*:\s*"([^"\\]*)"\s*,\s*"(?:arguments|input|parameters)"\s*:\s*\{/
// a wrapper the service put text in front of (`bash_abstract_command_0>{…}`):
// the same shape, wherever it starts
const NAMEHEAD = /\{\s*"name"\s*:\s*"([^"\\]*)"\s*,\s*"(?:arguments|input|parameters)"\s*:\s*\{/
const NAMETAG = /<\/?arg_(?:key|value)\s*>/

// nameCall is the call a name holds when it is one the model wrote there
// ({name, arguments}), null when it isn't: a name without the wrapper, one
// whose tool the request doesn't have, or one no field could be read from.
// The wrapper and the tags are the service's own handoff, so what stands
// between them is the model's text as it wrote it — a quote it left
// unescaped is read as the quote it is, the way repairedJSON reads a file's
// content. A value is JSON where the tool's schema says the field is no
// string and the text is one; else the text, cut where the value was cut.
export function nameCall(s, tools = []) {
  const text = String(s ?? "")
  // a wrapper the service put text in front of (`bash_abstract_command_0>{…}`)
  // is the call it holds, that text being no name the request has
  const at = text.indexOf("{")
  if (at < 0) return null
  const m = NAMECALL.exec(text.slice(at))
  if (!m) return null
  const name = m[1]
  const tool = tools.map((t) => t.function ?? t).find((t) => t?.name === name)
  if (!tool) return null
  const fields = nameFields(text.slice(at + m[0].length))
  const args = {}
  for (const [key, value] of fields) {
    // a field the schema says is no string is its JSON where it is one (a
    // number the model wrote, an object), else the text it is
    if (tool.parameters?.properties?.[key]?.type !== "string") {
      try {
        args[key] = JSON.parse(value.trim())
        continue
      } catch {}
    }
    args[key] = value
  }
  return Object.keys(args).length ? { name, arguments: args } : null
}

// nameFields reads a wrapper's body as its fields: a key, then its value.
// A tag stands where the service cut a colon or a quote, so a value ends at
// the tag that ends it, at the next key, or at the structure that closes it
// — and at a closing tag (`</description>`) whose name is a field's, because
// what follows such a tag is the service's own text, not the model's.
// What none of those reached is no field's text and is left out, so a call
// cut in the middle keeps what it has.
function nameFields(body) {
  const out = []
  let i = 0
  for (let n = 0; n < 64 && i < body.length; n++) {
    // between fields: blanks, a comma, or the tags that stand for either
    i += (body.slice(i).match(/^[\s,]+|^<\/?[a-z_]+\s*>/) || [""])[0].length
    if (body[i] !== '"') break
    const key = nameString(body, i, () => true)
    i = key.i
    if (!key.text) break
    const colon = body.slice(i).match(/^\s*:\s*/)
    if (colon) i += colon[0].length
    // a value the service cut at its tag: what stands after the tag is the
    // model's text (limit</arg_key><arg_value>55)
    i += (body.slice(i).match(/^(?:<\/?[a-z_]+\s*>)+/) || [""])[0].length
    let value
    if (body[i] === '"') {
      const v = nameString(body, i, (rest) => endsValue(rest))
      value = v.text
      i = v.i
      if (!value && !v.closed) break // an open quote with nothing in it
    } else {
      const rest = body.slice(i)
      const stop = valueEnd(rest)
      value = rest.slice(0, stop).replace(/^[\s,:]+/, "")
      // the field's own close: the structure that follows it, and a quote
      // the service cut it at where an escape isn't what stands before it
      value = value.replace(/[\s,}\]]+$/, "").replace(/(?<!\\)"$/, "").replace(/[\s,}\]]+$/, "")
      i += stop
      // nothing introduced a value (no colon, no quote, no tag) and none
      // stands: the wrapper is cut at the key, and an empty call read out
      // of it would be a call the model never wrote
      if (!value) break
    }
    out.push([key.text, value])
  }
  return out
}

// endsValue is what may stand after a string's closing quote: the structure
// that closes the field (`,`, `}`, `]`, the end), a tag that stands for one,
// or the next field's key.
function endsValue(rest) {
  if (/^\s*(?:[,}\]$]|<\/?[a-z_]+\s*>)/.test(rest)) return true
  return /^\s*"(?:[^"\\]|\\.)*"\s*(?::|<\/?[a-z_]+\s*>)/.test(rest)
}

// valueEnd is where an unquoted value runs out: the next key, a tag that
// ends it, or the structure that closes the field. A comma inside it is the
// model's own (sed -n 1,9p), so only a brace or a bracket closes a field.
function valueEnd(rest) {
  const stops = [
    rest.search(/"(?:(?:[^"\\<>]*)"\s*(?::|,|\s*<\/?[a-z_]+\s*>)|[^"\\<>]*<\/?[a-z_]+\s*>)/),
    rest.search(/<\/?[a-z_]+\s*>/),
    rest.search(/[}\]]/),
  ].filter((x) => x >= 0)
  return stops.length ? Math.min(...stops) : rest.length
}

// nameString reads the string at s[i] === '"', its escapes kept as written.
// ends says, for what follows a quote, whether that quote ended the string:
// a quote the model left unescaped inside a value is escaped as read on.
// `closed` is whether the model's own quote ended it, where the read ran
// into a tag or the end of the text.
function nameString(s, i, ends) {
  i++ // the opening quote
  let src = ""
  while (i < s.length) {
    const ch = s[i]
    if (ch === "\\") {
      src += s[i] + (s[i + 1] ?? "")
      i += 2
      continue
    }
    if (ch === "<") {
      // a tag ends the run: the service cut the value at it, whether it is
      // one of its own (`</arg_value>`) or a field's (`</description>`),
      // for neither is text the model wrote
      if (/^<\/?[a-z_][\w-]*\s*>/.test(s.slice(i))) break
    }
    if (ch === '"') {
      if (ends(s.slice(i + 1))) {
        i++
        return { text: decode(src), i, closed: true }
      }
      src += '\\"'
      i++
      continue
    }
    src += ch
    i++
  }
  return { text: decode(src), i, closed: false }
}

// decode is a string's own source as the string: the escapes the model wrote
// are the characters they stand for, a newline among them
function decode(src) {
  try {
    return JSON.parse('"' + escapeRaw(src) + '"')
  } catch {
    return src
  }
}

// toolNamed is the request's own name for a tool a model named otherwise
// (Read for read, list-files for list_files); name itself when the request
// has none like it. A tool it has none of goes on as named: the agent tells
// the model there's no such tool, which it can act on, where a call
// dropped here would end the turn with nothing.
export function toolNamed(name, tools) {
  const names = tools.map((t) => (t.function ?? t)?.name).filter(Boolean)
  if (!names.length || names.includes(name)) return name
  const norm = (n) => String(n).toLowerCase().replace(/[^a-z0-9]/g, "")
  return names.find((n) => norm(n) === norm(name)) ?? name
}

// unwrapped is a call's arguments with the layer a model put around them
// taken off: asked for {"name":…,"arguments":{…}}, some write the
// arguments as {"arguments":{…}} again, natively or in the block, and the
// agent got {"arguments":{"content":…,"path":…}} for its write (bee2an on
// X). A lone arguments, input, parameters or args key holding an object is
// that layer when the tool has no parameter of that name.
const WRAPS = ["arguments", "input", "parameters", "args"]
export function unwrapped(args, name, tools) {
  const t = tools.map((x) => x.function ?? x).find((f) => f?.name === name)
  if (!t) return args
  const props = t.parameters?.properties ?? {}
  let v = looseJSON(args)
  let changed = false
  for (let k = 0; k < 3 && v && typeof v === "object" && !Array.isArray(v); k++) {
    const keys = Object.keys(v)
    if (keys.length !== 1 || !WRAPS.includes(keys[0]) || keys[0] in props) break
    let inner = v[keys[0]]
    if (typeof inner === "string") inner = looseJSON(inner)
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) break
    v = inner
    changed = true
  }
  return changed ? JSON.stringify(v) : args
}

// DeepSeek's tags, with its full-width bar or a plain one
const DSML = String.raw`<\s*\/?\s*[|｜][\s|｜]*DSML[\s|｜]*`
const DSML_AT = new RegExp(DSML)
const DSML_TAG = new RegExp("^" + DSML + "[^<>]*>")
const DSML_INVOKE = new RegExp(String.raw`^<\s*[|｜][\s|｜]*DSML[\s|｜]*invoke\s+name\s*=\s*"([^"]+)"\s*>`)
const DSML_INVOKE_AT = new RegExp(String.raw`<\s*[|｜][\s|｜]*DSML[\s|｜]*invoke\s+name\s*=`)
const DSML_CLOSE = new RegExp(String.raw`<\s*\/\s*[|｜][\s|｜]*DSML[\s|｜]*invoke\s*>`)
const DSML_PARAM = new RegExp(String.raw`<\s*[|｜][\s|｜]*DSML[\s|｜]*parameter\s+name\s*=\s*"([^"]+)"((?:\s+\w+\s*=\s*"[^"]*")*)\s*>([\s\S]*?)` + DSML + String.raw`parameter\s*>`, "g")
// Anthropic's and Qwen's call tags (xmlCall): where one starts, an
// opener still being written, the openers a wrapper is followed by, and
// the next call's opener
const XML_AT = /<(?:antml:)?(?:function_calls>|invoke\s+name\s*=|function=)/
const XML_HOLD = /<(?:antml:)?(?:invoke\s[^<>]{0,300}|function=[^<>]{0,300})$/
const XML_STARTS = ["<invoke ", "<antml:invoke ", "<function="]
const XML_NEXT = /<(?:antml:)?invoke\s+name\s*=|<function=/
// what is left after a call: blanks, our close, DeepSeek's tags but the
// next call's, the closes of Anthropic's and Qwen's
const LEFTOVER = new RegExp(String.raw`^(?:\s+|<\/tool_?calls?>|<tool_?calls>|<\/(?:antml:)?(?:function_calls|invoke|function)>|` + DSML + String.raw`(?![\s|｜]*invoke\b)[^<>]*>)+`)
// what text may be the start of, so held back
const MARKS = [OPEN, CLOSE, "<toolcall>", "</toolcall>", "<｜DSML｜", "<|DSML|", "</｜DSML｜", "</|DSML|", '{"reasoning_content"', "<function_calls>", "</function_calls>", "<antml:function_calls>", "</antml:function_calls>", "<invoke ", "<antml:invoke ", "</invoke>", "</antml:invoke>", "<function=", "</function>"]
// reasoning a model wrote into its text as JSON
const REASON_AT = /\{\s*"reasoning_content"\s*:/
const MARK_MAX = Math.max(...MARKS.map((m) => m.length))

// dsmlArgs is the arguments of a DSML invoke as JSON: a parameter marked
// string="true" is its text, any other its JSON (its text when not JSON)
function dsmlArgs(body) {
  const args = {}
  for (const p of body.matchAll(DSML_PARAM)) {
    if (/string\s*=\s*"true"/.test(p[2])) {
      args[p[1]] = p[3]
      continue
    }
    try {
      args[p[1]] = JSON.parse(p[3].trim())
    } catch {
      args[p[1]] = p[3]
    }
  }
  return JSON.stringify(args)
}

// objectEnd is where the JSON object starting at from (after blanks) ends:
// past its closing brace, -1 when it isn't whole yet, -2 when there's none
export function objectEnd(s, from) {
  let k = from
  while (k < s.length && /\s/.test(s[k])) k++
  if (k >= s.length) return -1
  if (s[k] !== "{") return -2
  let depth = 0
  let str = false
  let esc = false
  for (; k < s.length; k++) {
    const ch = s[k]
    if (str) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') str = false
      continue
    }
    if (ch === '"') str = true
    else if (ch === "{") depth++
    else if (ch === "}" && --depth === 0) return k + 1
  }
  return -1
}

// looseJSON reads a JSON object as a model writes one: a string holding a
// raw newline or tab (a file's content written out, #799) is read as if
// they were escaped. null when it isn't one even so.
export function looseJSON(s) {
  for (const t of [s, escapeRaw(s)]) {
    try {
      const v = JSON.parse(t)
      if (v && typeof v === "object" && !Array.isArray(v)) return v
    } catch {}
  }
  return null
}

// escapeRaw escapes the control characters inside JSON strings
function escapeRaw(s) {
  let out = ""
  let str = false
  let esc = false
  for (const ch of String(s ?? "")) {
    if (str && !esc && ch < " ") {
      out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")
      continue
    }
    if (str && ch === "\\" && !esc) esc = true
    else {
      if (ch === '"' && !esc) str = !str
      esc = false
    }
    out += ch
  }
  return out
}

// callArgs is a tagged block's arguments as JSON: under arguments (an
// object, or a string of one), input or parameters, else the block's other
// keys, as a model that writes them beside the name means them (#799: a
// write that went out as {})
export function callArgs(v) {
  let a = v.arguments ?? v.input ?? v.parameters
  if (a === undefined) {
    const { name, type, id, ...rest } = v
    a = rest
  }
  if (typeof a === "string") return a.trim() ? (looseJSON(a) ? JSON.stringify(looseJSON(a)) : a) : "{}"
  return JSON.stringify(a ?? {})
}

// nativeCall is a tool call as Trae's events carry one
export function nativeCall(tc) {
  const f = tc?.function ?? tc?.function_call ?? tc
  const name = f?.name ?? tc?.tool_name ?? ""
  const index = Number.isInteger(tc?.index) ? tc.index : null
  const a = f?.arguments ?? f?.args ?? tc?.params ?? tc?.input ?? tc?.parameters ?? ""
  const args = typeof a === "string" ? a : JSON.stringify(a)
  if (!name && index === null && !tc?.id && !args) return null
  return { id: tc?.id || tc?.tool_call_id || "", index, name: String(name), arguments: args }
}

// NativeCalls puts together the tool calls Trae streams: a call comes in
// several events under one id (or index), each with the arguments so far
// or only the new piece, so a call is sent on once the answer is whole,
// NativeCalls puts together the tool calls Trae streams: a call comes in
// several events under one id (or index), each with the arguments so far
// or only the new piece, so a call is sent on once the answer is whole,
// not from its first event (#799: bash's command cut to `echo "T`)
export class NativeCalls {
  constructor() {
    this.calls = []
  }
  push(tc) {
    const c = nativeCall(tc)
    if (!c) return
    let o = this.calls.find((x) => (c.id && x.id === c.id) || (!c.id && c.index !== null && x.index === c.index))
    if (!o && !c.id && c.index === null)
      o = this.calls.findLast((x) => x.name === c.name && (x.arguments === c.arguments || (!done(x.arguments) && c.arguments.startsWith(x.arguments))))
    // a piece with nothing to say whose it is (or an index its call's
    // first event didn't give) belongs to the call still being written
    if (!o && !c.name && !c.id) {
      o = this.calls.findLast((x) => !done(x.arguments))
      if (o && c.index !== null && o.index !== null && o.index !== c.index) o = null
    }
    if (!o) {
      if (!c.name) return
      this.calls.push({ ...c })
      return
    }
    // a name comes as the arguments do: a snapshot that grows. A name that
    // starts with what was read is that snapshot further along, and takes
    // its place — a wrapper cut short at a tag, then the whole call again.
    // A name that doesn't start with it is a piece of the name's own, or
    // one no snapshot explains, and the first is kept as it was
    if (!o.name) o.name = c.name
    else if (c.name && c.name.startsWith(o.name) && c.name !== o.name) o.name = c.name
    if (c.index !== null && o.index === null) o.index = c.index
    const prev = o.arguments
    const next = c.arguments
    if (!next || prev.startsWith(next)) return // nothing new
    if (next.startsWith(prev) || done(prev)) o.arguments = next // the arguments so far
    else if (resent(prev, next)) o.arguments = next // the whole call again, written apart (plugins#24)
    else o.arguments = prev + next // a piece
  }
  take(tools = []) {
    return this.calls.filter((c) => c.name).map(({ id, name, arguments: a }) => {
      // a name that holds the whole call, as the client's wrapper or in
      // GLM's template: that call, its arguments the name's when it gave
      // none of its own. The wrapper is read as JSON where it is whole —
      // its nesting is its own — and as the service's handoff where it was
      // left mid-call, a wrapper written with a space (`{ "name"`) whole
      // like any other
      const w = name.trimStart().startsWith("{") ? looseJSON(name) ?? nameCall(name, tools)
        : NAMEHEAD.test(name) ? nameCall(name, tools)
        : name.includes("<arg_key>") ? glmCall(name, tools) : null
      if (w?.name) {
        name = String(w.name)
        // the name's own arguments are the model's; what the name read fills
        // the fields they left (the wrapper's text is the whole call where
        // Trae moved the arguments with it, and the rest where it did not)
        a = nameArgs(a, w)
      }
      const v = a && !done(a) ? looseJSON(a) : null
      return { id: id || callId(), name, arguments: v ? JSON.stringify(v) : a || "{}" }
    })
  }
}

// nameArgs is the arguments of a call a name held: the native call's own
// where it carried them, else the name's, and the two together where each
// has a field the other hasn't — the service moves the arguments it read
// into the native call and leaves the rest in the name. The name's side is
// read the way main reads a whole name (`callArgs`: `arguments`, `input`,
// `parameters`, arguments given as a string, or the flat fields), so what
// main already read keeps reading the same. The two stand together only as
// two sets of fields; a call's own arguments that are not that — text the
// service cut, or a value that isn't a call's fields — go on as they stand,
// which is what main passed on and what the agent can answer.
function nameArgs(native, fromName) {
  const a = typeof native === "string" ? native.trim() : ""
  const named = callArgs(fromName)
  if (!a || a === "{}") return named
  const own = looseJSON(a), side = looseJSON(named)
  if (!own || !side || typeof own !== "object" || typeof side !== "object" || Array.isArray(own) || Array.isArray(side)) return a
  return JSON.stringify({ ...side, ...own })
}

// resent says next is the call's whole arguments sent again after a
// partial snapshot, not a piece of them: Trae resends a snapshot whose
// punctuation isn't the first one's (− for -, ′ for '), so it doesn't
// start with it. A whole object under the same first key as prev's, which
// prev and it joined don't make whole; a piece that is a value of its own
function resent(prev, next) {
  const key = (s) => s.match(/^\s*\{\s*"((?:[^"\\]|\\.)*)"/)?.[1]
  if (!next.trimStart().startsWith("{") || !done(next) || done(prev + next)) return false
  const k = key(prev)
  return k !== undefined && k === key(next)
}

// done says arguments are a whole JSON value already
function done(a) {
  if (!a) return false
  try {
    JSON.parse(a)
    return true
  } catch {
    return false
  }
}
