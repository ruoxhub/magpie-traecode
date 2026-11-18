// 工具调用的文本形态：模型把调用写成文本时也要读成结构化 tool_calls。
//
// 每条断言都对应一个真机见过的形态（GLM 模板、DeepSeek DSML、Anthropic/Qwen 的
// 标签、OpenAI 线格式、裸对象），以及「不能误伤」的一面：代码块里的标签、读不出
// 来的块、没有声明工具时的散文。

import test from "node:test"
import assert from "node:assert/strict"

import { TextTools, glmCall, looseJSON, nameCall, toolNamed, unwrapped, CUT_SHORT } from "../lib/tooltext.mjs"
import { aggregate, textCall } from "../lib/sse.mjs"

const bash = {
  type: "function",
  function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
}
const write = {
  type: "function",
  function: { name: "write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } },
}

const OPEN = "<tool_call>"
const CLOSE = "</tool_call>"
const DSML = "\uff5cDSML\uff5c"

// read 把一整段文本喂给 TextTools，一次冲尾。
function read(text, tools = [bash, write]) {
  const tt = new TextTools(tools)
  const a = tt.push(text)
  const b = tt.push("", true)
  return {
    text: a.text + b.text,
    calls: [...a.calls, ...b.calls],
    reasoning: a.reasoning + b.reasoning,
    error: a.error || b.error,
  }
}

test("<tool_call>{JSON}</tool_call>：读成一次调用，标签不进正文", () => {
  const r = read(`好，我来跑一下：${OPEN}{"name":"bash","arguments":{"command":"ls -la"}}${CLOSE}`)
  assert.equal(r.text, "好，我来跑一下：")
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "bash")
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { command: "ls -la" })
})

test("块被分片切开也能读：TextTools 会把半个块留在 buf 里等下一片", () => {
  const tt = new TextTools([bash])
  const a = tt.push(`跑：${OPEN}{"name":"ba`)
  assert.equal(a.calls.length, 0, "还没写完不能当调用发出去")
  assert.equal(a.text, "跑：")
  // 块写完了，但 close 之后还可能跟别的文字（GLM 会在后面留尾巴），所以还等一片
  const b = tt.push(`sh","arguments":{"command":"ls"}}${CLOSE}`)
  assert.equal(b.calls.length, 0)
  assert.equal(b.text, "")
  // 流结束时才确定没有后续，此时吐出调用
  const c = tt.push("", true)
  assert.equal(c.calls.length, 1)
  assert.equal(c.calls[0].name, "bash")
  assert.deepEqual(JSON.parse(c.calls[0].arguments), { command: "ls" })
  assert.equal(c.error, undefined)
})

test("块后面紧跟正文：下一片就到了，不必等到流结束", () => {
  const tt = new TextTools([bash])
  tt.push(`${OPEN}{"name":"bash","arguments":{"command":"ls"}}${CLOSE}`)
  const b = tt.push("好，跑完了")
  assert.equal(b.calls.length, 1)
  assert.equal(b.text, "好，跑完了")
})

test("GLM 模板：name + <arg_key>/<arg_value>", () => {
  const r = read(`${OPEN}bash<arg_key>command</arg_key><arg_value>ls -la</arg_value>${CLOSE}`)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "bash")
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { command: "ls -la" })
})

test("GLM 在 close 前留了多余的 } / 引号 / >：一并丢掉（magpie#1945）", () => {
  const r = read(`${OPEN}{"name":"bash","arguments":{"command":"ls"}}${CLOSE}`)
  assert.equal(r.calls.length, 1)
  assert.equal(r.text, "")
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { command: "ls" })
})

test("DeepSeek 的 DSML：invoke + parameter，string=true 的参数保持字符串", () => {
  const text = `先看看<${DSML}invoke name="bash"><${DSML}parameter name="command" string="true">ls -la</${DSML}parameter></${DSML}invoke>`
  const r = read(text)
  assert.equal(r.text, "先看看")
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "bash")
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { command: "ls -la" })
})

test("DSML 里非字符串参数按 JSON 读（数字就是数字）", () => {
  const D = "|DSML|"
  const text = `<${D}invoke name="bash"><${D}parameter name="timeout">30</${D}parameter></${D}invoke>`
  const tools = [{ type: "function", function: { name: "bash", parameters: { properties: { timeout: { type: "number" } } } } }]
  const r = read(text, tools)
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { timeout: 30 })
})

test("Anthropic / Qwen 的 <function_calls><invoke name=...><parameter name=...>", () => {
  const text = `<function_calls><invoke name="write"><parameter name="path">a.txt</parameter><parameter name="content">hi</parameter></invoke></function_calls>`
  const r = read(text)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "write")
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { path: "a.txt", content: "hi" })
})

test("Qwen 的 <function=name><parameter=k>v</parameter></function>", () => {
  const text = `<function=bash><parameter=command>ls</parameter></function>`
  const r = read(text)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "bash")
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { command: "ls" })
})

test("OpenAI 线格式写成文本：tool_calls 对象独占一行时读成调用", () => {
  const text = '我来调用。\n{"tool_calls":[{"type":"function","function":{"name":"bash","arguments":"{\\"command\\":\\"ls\\"}"}}]}'
  const r = read(text)
  assert.equal(r.text, "我来调用。\n")
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "bash")
  assert.deepEqual(JSON.parse(r.calls[0].arguments), { command: "ls" })
})

test("没声明过的工具写在文本里：仍读出来（让 agent 告诉模型没有这个工具，比丢掉强）", () => {
  const r = read(`${OPEN}{"name":"nonexistent","arguments":{}}${CLOSE}`)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "nonexistent")
})

test("代码块里的 <tool_call> 是散文，不是调用", () => {
  const text = "这样写：\n```\n" + OPEN + '{"name":"bash","arguments":{"command":"ls"}}' + CLOSE + "\n```\n"
  const r = read(text)
  assert.equal(r.calls.length, 0)
  assert.match(r.text, /<tool_call>/)
})

test("读不出来的块（截断）报错，不当正文发出去", () => {
  const r = read(`${OPEN}{"name":"bash","arguments":{"command":"ls"`)
  assert.equal(r.error, CUT_SHORT)
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, "")
})

test("思维链写成 reasoning_content 对象：读成 reasoning，不进正文", () => {
  const r = read('先想一下{"reasoning_content":"我需要先看目录"}然后再说')
  assert.equal(r.reasoning, "我需要先看目录")
  assert.equal(r.text, "先想一下然后再说")
})

test("glmCall：schema 说是字符串的字段保持原文，否则按 JSON 读", () => {
  const tools = [{ type: "function", function: { name: "write", parameters: { properties: { path: { type: "string" }, n: { type: "number" } } } } }]
  const v = glmCall("write<arg_key>path</arg_key><arg_value>a.txt</arg_value><arg_key>n</arg_key><arg_value>3</arg_value>", tools)
  assert.equal(v.name, "write")
  assert.deepEqual(v.arguments, { path: "a.txt", n: 3 })
})

test("glmCall：只有名字、且名字不是声明过的工具时不算调用", () => {
  assert.equal(glmCall("hello", [bash]), null)
  assert.equal(glmCall("bash", [bash]).name, "bash")
})

test("nameCall：上游把整段调用塞进 name 字段时也能读出来", () => {
  const v = nameCall('bash_abstract_command_0>{"name":"bash","arguments":{"command</arg_key><arg_value>ls</arg_value>', [bash])
  assert.equal(v.name, "bash")
  assert.deepEqual(v.arguments, { command: "ls" })
})

test("toolNamed：模型写错大小写/分隔符时对回请求里的名字", () => {
  assert.equal(toolNamed("Read", [{ type: "function", function: { name: "read" } }]), "read")
  assert.equal(toolNamed("list-files", [{ type: "function", function: { name: "list_files" } }]), "list_files")
  // 完全没有相似的就原样返回（让 agent 告诉模型没这个工具）
  assert.equal(toolNamed("nope", [{ type: "function", function: { name: "read" } }]), "nope")
})

test("unwrapped：模型把参数又包了一层 arguments 时拆掉", () => {
  const args = JSON.stringify({ arguments: { command: "ls" } })
  assert.deepEqual(JSON.parse(unwrapped(args, "bash", [bash])), { command: "ls" })
  // 工具真有叫 arguments 的参数时不动
  const odd = [{ type: "function", function: { name: "x", parameters: { properties: { arguments: {} } } } }]
  assert.deepEqual(JSON.parse(unwrapped(args, "x", odd)), { arguments: { command: "ls" } })
})

test("looseJSON：字符串里有裸换行（模型把文件内容直接写进去）也能读", () => {
  const v = looseJSON('{"path":"a.txt","content":"line1\nline2"}')
  assert.equal(v.content, "line1\nline2")
})

// ---- 接到聚合路径上 --------------------------------------------------------------

test("aggregate：文本形态的调用会出现在非流式结果里，正文里不留标签", () => {
  const events = [
    { event: "output", response: "跑一下：" },
    { event: "output", response: `${OPEN}{"name":"bash","arguments":{"command":"ls"}}${CLOSE}` },
    { event: "done", finishReason: "stop", completed: true },
  ]
  const r = aggregate(events, { tools: [bash] })
  assert.equal(r.content, "跑一下：")
  assert.equal(r.toolCalls.length, 1)
  assert.equal(r.toolCalls[0].function.name, "bash")
  assert.equal(r.finishReason, "tool_calls")
})

test("aggregate：没声明工具时不解析（那一定是散文）", () => {
  const events = [{ event: "output", response: `${OPEN}{"name":"bash","arguments":{"command":"ls"}}${CLOSE}` }]
  const r = aggregate(events)
  assert.equal(r.toolCalls.length, 0)
  assert.match(r.content, /<tool_call>/)
})

test("aggregate：原生调用与文本调用同时出现时都保留", () => {
  const events = [
    {
      event: "output",
      response: `${OPEN}{"name":"write","arguments":{"path":"a","content":"x"}}${CLOSE}`,
      toolCalls: [{ id: "c1", index: 0, function_call: { name: "bash", arguments: '{"command":"ls"}' } }],
    },
  ]
  const r = aggregate(events, { tools: [bash, write] })
  assert.equal(r.toolCalls.length, 2)
  assert.deepEqual(r.toolCalls.map((c) => c.function.name).sort(), ["bash", "write"])
})

test("aggregate：文本调用读不出来时抛错（这一轮不该当答案发出去）", () => {
  const events = [{ event: "output", response: `${OPEN}{"name":"bash","arguments":{"command":"ls"` }]
  assert.throws(() => aggregate(events, { tools: [bash] }), /cut short/)
})

test("textCall：转成流式分片的形状（带 id / type / index）", () => {
  const c = textCall({ name: "bash", arguments: '{"command":"ls"}' })
  assert.equal(c.type, "function")
  assert.equal(c.index, 0)
  assert.ok(c.id.startsWith("call_"))
  assert.equal(c.function.name, "bash")
})
