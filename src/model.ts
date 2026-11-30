// 模型层：Anthropic Messages API 客户端（流式）。
// 为什么是 Anthropic 协议而不是 01 §8.3 写的 "仅 OpenAI 兼容"：
// 实测 MODOU_BASE_URL 的 /v1/chat/completions 返回 401/404，/v1/messages 返回 200 且支持
// 流式 + tool_use + thinking + cache_control。设计文档随之修正（见 docs/13 §2）。
import type { Message, ToolDef } from './types.ts';

export interface ModelConfig {
  baseUrl: string;       // 不含 /v1
  authToken: string;
  model: string;
  maxTokens: number;
  timeoutMs: number;
  /**
   * 采样温度。未设置时走端点默认——那意味着同一任务多次运行会有不同轮数，
   * 实测 token 波动达 2.2×（20 §10.3），把方差压过了要测的效应。
   * 设成 0 可以让实验可复现；但要注意 temperature=0 不保证完全确定性（服务端实现相关）。
   */
  temperature?: number;
}

export function readModelConfig(env = process.env): ModelConfig {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new ConfigError(`环境变量 ${k} 未设置。导出它后重试：export ${k}=...`);
    return v;
  };
  // MODOU_MODEL 是主档；三个 DEFAULT_*_MODEL 见 resolveModel()
  return {
    baseUrl: need('MODOU_BASE_URL').replace(/\/+$/, ''),
    authToken: need('MODOU_AUTH_TOKEN'),
    model: need('MODOU_MODEL'),
    maxTokens: Number(env.MODOU_MAX_TOKENS ?? 8192),
    timeoutMs: Number(env.MODOU_TIMEOUT_MS ?? 600_000),
    // MODOU_TEMPERATURE=0 打开确定性模式，用于压方差做对照实验
    temperature: env.MODOU_TEMPERATURE != null && env.MODOU_TEMPERATURE !== '' ? Number(env.MODOU_TEMPERATURE) : undefined,
  };
}

// 四档模型变量必须都真实接线：role → env 变量名。
// 缺哪个档的变量就退回 MODOU_MODEL，并在 doctor 里报告"该档未显式配置"。
const TIER_ENV = {
  haiku: 'MODOU_DEFAULT_HAIKU_MODEL',
  sonnet: 'MODOU_DEFAULT_SONNET_MODEL',
  opus: 'MODOU_DEFAULT_OPUS_MODEL',
  reasoning: 'MODOU_REASONING_MODEL',
} as const;
export type ModelTier = keyof typeof TIER_ENV;

export function resolveModel(tier: ModelTier, env = process.env): { model: string; explicit: boolean } {
  const explicit = env[TIER_ENV[tier]];
  if (explicit) return { model: explicit, explicit: true };
  const fallback = env.MODOU_MODEL;
  if (!fallback) throw new ConfigError(`环境变量 ${TIER_ENV[tier]} 与 MODOU_MODEL 均未设置。`);
  return { model: fallback, explicit: false };
}

export class ConfigError extends Error {}
export class ApiError extends Error {
  status?: number;
  retryable: boolean;
  constructor(message: string, status?: number, retryable = false) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

export interface Usage { input: number; output: number; cacheRead: number; cacheCreate: number }
export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_start'; id: string; name: string }
  | { type: 'tool_json'; id: string; partial: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'stop'; reason: string };

export interface CompletionResult {
  content: Array<Record<string, unknown>>;  // 原样回灌给下一轮（含 thinking 块与签名）
  stopReason: string;
  usage: Usage;
}

const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

/**
 * 流式完成。onEvent 按到达顺序回调；返回完整 assistant content 供下一轮使用。
 * 不缓存全文，不解析除 SSE 之外的东西。
 */
export async function streamMessage(
  cfg: ModelConfig,
  req: { system: string; messages: Message[]; tools: ToolDef[]; model?: string; maxTokens?: number },
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<CompletionResult> {
  const body = {
    model: req.model ?? cfg.model,
    max_tokens: req.maxTokens ?? cfg.maxTokens,
    // 显式传 temperature：不传就走端点默认，实验无法复现（见 ModelConfig 注释）
    ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
    stream: true,
    // 稳定前缀：system 固定在最前，缓存控制挂在这里（06 §3.6）
    system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
    tools: req.tools.length ? req.tools : undefined,
    messages: req.messages,
  };

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`模型请求超时 ${cfg.timeoutMs}ms`)), cfg.timeoutMs);
  const onOuterAbort = () => abort.abort(new Error('用户中断'));
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  try {
    const res = await fetch(`${cfg.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': cfg.authToken,
        authorization: `Bearer ${cfg.authToken}`,   // 网关兼容：两种头都带
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 800);
      throw new ApiError(`模型返回 HTTP ${res.status}：${text}`, res.status, RETRY_STATUS.has(res.status));
    }
    if (!res.body) throw new ApiError('模型返回空响应体（非流式）');

    const content: Array<Record<string, unknown>> = [];
    const usage = emptyUsage();
    let stopReason = 'end_turn';
    let buf = '';
    const dec = new TextDecoder();

    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let idx: number;
      // SSE 帧以空行分隔；跨 chunk 的残行留在 buf
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (!data) continue;
        let j: any;
        try { j = JSON.parse(data); } catch { continue; }

        switch (j.type) {
          case 'content_block_start': {
            const b = { ...j.content_block };
            content[j.index] = b;
            if (b.type === 'tool_use') { b.input = {}; b._json = ''; onEvent({ type: 'tool_start', id: b.id, name: b.name }); }
            break;
          }
          case 'content_block_delta': {
            const b = content[j.index];
            if (!b) break;
            const d = j.delta;
            if (d.type === 'text_delta') { b.text = (b.text ?? '') + d.text; onEvent({ type: 'text', text: d.text }); }
            else if (d.type === 'thinking_delta') { b.thinking = (b.thinking ?? '') + d.thinking; onEvent({ type: 'thinking', text: d.thinking }); }
            else if (d.type === 'signature_delta') { b.signature = (b.signature ?? '') + d.signature; }
            else if (d.type === 'input_json_delta') { b._json = String(b._json ?? '') + String(d.partial_json ?? ''); onEvent({ type: 'tool_json', id: String(b.id ?? ''), partial: String(d.partial_json ?? '') }); }
            break;
          }
          case 'content_block_stop': {
            const b = content[j.index];
            if (b?.type === 'tool_use') {
              try { b.input = JSON.parse(String(b._json || '{}')); }
              catch { b.input = {}; b._parseError = b._json; }
              delete b._json;
            }
            break;
          }
          case 'message_delta': {
            if (j.usage) {
              usage.input += j.usage.input_tokens ?? 0;
              usage.output += j.usage.output_tokens ?? 0;
              onEvent({ type: 'usage', usage });
            }
            if (j.delta?.stop_reason) stopReason = j.delta.stop_reason;
            break;
          }
          case 'message_start': {
            const u = j.message?.usage;
            if (u) {
              usage.input += u.input_tokens ?? 0;
              usage.cacheRead += u.cache_read_input_tokens ?? 0;
              usage.cacheCreate += u.cache_creation_input_tokens ?? 0;
            }
            break;
          }
          case 'error': {
            throw new ApiError(`流内错误：${JSON.stringify(j.error ?? j).slice(0, 400)}`, undefined, true);
          }
        }
      }
    }

    onEvent({ type: 'stop', reason: stopReason });
    return { content: content.filter(Boolean), stopReason, usage };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

/** 指数退避重试；只重试可重试错误（429/5xx/网络）。 */
export async function withRetry<T>(fn: () => Promise<T>, tries = 3, baseMs = 800): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      const retryable = e instanceof ApiError ? e.retryable : e instanceof TypeError; // fetch 网络错误是 TypeError
      if (!retryable || i === tries - 1) throw e;
      await new Promise(r => setTimeout(r, baseMs * 2 ** i));
    }
  }
  throw last;
}