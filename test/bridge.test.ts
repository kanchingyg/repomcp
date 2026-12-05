import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  hijackStdoutForMcp,
  jsonRpcFrameLog,
  dispatchMcpMessage,
  setGuards,
  resetLoopBreaker,
  checkLoopBreaker,
  guardMutatingTool,
  windowsToWsl,
  wslToWindows,
} from "../src/bridge.js";
import { headTailTruncate, buildRecencyAnchor, anchorPromptTail, StreamToolJsonAbort } from "../src/checkpoints.js";
import { parseDirtyToolCall } from "../src/dirty-parser.js";
import { applyReasoningContentPolicy, createReasoningState, sanitizeRequestBody, normalizeToolChoice, detectProvider } from "../src/providers.js";

describe("MCP Blindaje 4", () => {
  let stderrChunks: string[];

  beforeEach(() => {
    stderrChunks = [];
    jsonRpcFrameLog.length = 0;
    const nativeStderr = process.stderr.write.bind(process.stderr);
    hijackStdoutForMcp();
    process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
      stderrChunks.push(String(chunk));
      return nativeStderr(chunk as Buffer, ...(args as [BufferEncoding?, (err?: Error) => void?]));
    }) as typeof process.stderr.write;
  });

  it("routes console.log noise to stderr and keeps JSON-RPC on stdout", async () => {
    const tool = {
      name: "echo_path",
      description: "echo",
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
    };
    dispatchMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { tools: [tool], handlers: {} },
    );
    dispatchMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "echo_path",
          arguments: { path: "C:\\proj\\foo.ts" },
        },
      },
      {
        tools: [tool],
        pathToWsl: true,
        handlers: {
          echo_path: async (args) => {
            process.stdout.write("NOISE\n");
            return args;
          },
        },
      },
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(jsonRpcFrameLog.join("")).toContain('"jsonrpc"');
    expect(stderrChunks.join("")).toContain("NOISE");
    const lastLine = jsonRpcFrameLog[jsonRpcFrameLog.length - 1].trim();
    const frame = JSON.parse(lastLine);
    expect(frame.result.content[0].text).toContain("/mnt/c/proj/foo.ts");
  });
});


describe("Blindaje 1", () => {
  beforeEach(() => {
    resetLoopBreaker();
    setGuards({ allowWrite: false, dryRun: false });
  });

  it("returns isError when tools/call has no handler", async () => {
    jsonRpcFrameLog.length = 0;
    hijackStdoutForMcp();
    const tool = {
      name: "orphan_tool",
      description: "no handler registered",
      inputSchema: { type: "object", properties: {} },
      mutates: false,
    };
    dispatchMcpMessage(
      { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "orphan_tool", arguments: {} } },
      { tools: [tool], handlers: {} },
    );
    await new Promise((r) => setTimeout(r, 50));
    const frame = JSON.parse(jsonRpcFrameLog[jsonRpcFrameLog.length - 1].trim());
    expect(frame.result.isError).toBe(true);
    expect(frame.result.content[0].text).toBe("no handler");
  });

  it("dry-run blocks mutating tools but runs read-only tools", async () => {
    jsonRpcFrameLog.length = 0;
    setGuards({ dryRun: true, allowWrite: false });
    const readTool = {
      name: "read_one",
      description: "read",
      inputSchema: { type: "object", properties: {} },
      mutates: false,
    };
    const writeTool = {
      name: "write_one",
      description: "write",
      inputSchema: { type: "object", properties: {} },
      mutates: true,
    };
    dispatchMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "write_one", arguments: {} },
      },
      {
        tools: [readTool, writeTool],
        handlers: { read_one: async () => ({ ok: "read" }), write_one: async () => ({ ok: "write" }) },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    const blocked = JSON.parse(jsonRpcFrameLog[jsonRpcFrameLog.length - 1].trim());
    expect(blocked.result.isError).toBe(true);
    expect(blocked.result.content[0].text).toMatch(/dry-run/);

    dispatchMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "read_one", arguments: {} },
      },
      {
        tools: [readTool, writeTool],
        handlers: { read_one: async () => ({ ok: "read" }), write_one: async () => ({ ok: "write" }) },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    const ran = JSON.parse(jsonRpcFrameLog[jsonRpcFrameLog.length - 1].trim());
    expect(ran.result.isError).toBeUndefined();
    expect(ran.result.content[0].text).toContain("read");
  });

  it("blocks mutating tools without allow-write", () => {
    const g = guardMutatingTool({
      name: "x",
      description: "d",
      inputSchema: { type: "object", properties: {} },
      mutates: true,
    });
    expect(g.blocked).toBe(true);
  });

  it("loop breaker on third identical call", () => {
    expect(checkLoopBreaker("t", { a: 1 })).toBeNull();
    expect(checkLoopBreaker("t", { a: 1 })).toBeNull();
    expect(checkLoopBreaker("t", { a: 1 })).toMatch(/LOOP_BREAKER/);
  });
});


describe("Blindaje 2", () => {
  it("head+tail truncation", () => {
    const long = "H".repeat(200) + "T".repeat(200);
    const out = headTailTruncate(long, 200);
    expect(out).toContain("TRUNCATED");
    expect(out.startsWith("HHH")).toBe(true);
    expect(out.endsWith("TTT")).toBe(true);
  });

  it("recency anchor at end of prompt", () => {
    const anchor = buildRecencyAnchor([
      { name: "run_check", summary: "Run repo check" },
    ]);
    const prompt = "SYSTEM\n...\nASSISTANT:";
    const anchored = anchorPromptTail(prompt, anchor);
    expect(anchored.indexOf(anchor)).toBeLessThan(anchored.lastIndexOf("ASSISTANT:"));
  });
});


describe("Blindaje 5", () => {
  it("reasoning_content replay vs strip", () => {
    let state = createReasoningState();
    const msgs = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "ok",
        reasoning_content: "think",
        tool_calls: [{}],
      },
      { role: "tool", content: "{}" },
    ];
    const r1 = applyReasoningContentPolicy(msgs, state);
    expect(r1.messages[1].reasoning_content).toBe("think");
    state = r1.state;
    const msgs2 = [
      ...msgs,
      { role: "user", content: "next" },
      { role: "assistant", content: "done", reasoning_content: "old" },
    ];
    const r2 = applyReasoningContentPolicy(msgs2, state);
    expect(r2.messages[1].reasoning_content).toBeUndefined();
  });

  it("parses Kimi GLM Qwen and IQ1 broken JSON", () => {
    const kimi =
      '<|tool_calls_section_begin|><|tool_call_begin|>functions.run:0<|tool_call_argument_begin|>{"target":"x"}<|tool_call_end|><|tool_calls_section_end|>';
    expect(parseDirtyToolCall(kimi)?.name).toBe("run");

    const glm =
      '<|tool_call_begin|>run_check<|tool_call_sep|>{"target":"a"}<|tool_call_end|>';
    expect(parseDirtyToolCall(glm)?.arguments.target).toBe("a");

    const qwen = "✿FUNCTION✿: run_check\n✿ARGS✿: {'target': 'z'}\n";
    expect(parseDirtyToolCall(qwen)?.name).toBe("run_check");

    const iq = "{'cmd': 'ls'}";
    expect(parseDirtyToolCall(iq)?.arguments).toEqual({ cmd: "ls" });
  });

  it("stream abort when tool JSON closes", () => {
    const guard = new StreamToolJsonAbort();
    expect(guard.feed('<tool_call>{"name":"t","arguments":{')).toBe(false);
    expect(guard.feed("}}")).toBe(true);
  });

  it("provider sanitization", () => {
    const body = sanitizeRequestBody(
      { temperature: 0.2, top_p: 0.9, model: "deepseek-reasoner" },
      "deepseek-reasoner",
    );
    expect(body.temperature).toBeUndefined();
    expect(normalizeToolChoice("required", detectProvider("https://dashscope.aliyuncs.com"))).toBe(
      "auto",
    );
  });
});


describe("path normalize", () => {
  it("translates windows and wsl", () => {
    expect(windowsToWsl("C:\\proj\\foo.ts")).toBe("/mnt/c/proj/foo.ts");
    expect(wslToWindows("/mnt/c/proj/foo.ts")).toBe("C:\\proj\\foo.ts");
  });
});

