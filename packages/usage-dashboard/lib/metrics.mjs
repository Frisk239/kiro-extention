/**
 * Registry of every metric the dashboard exposes, with an explicit honesty label.
 *
 *   measured  - read directly out of Kiro's own files, no inference
 *   derived   - arithmetic on measured values only (still exact)
 *   estimated - depends on the char->token model in lib/tokens.mjs
 *   attributed- measured, but attached to a model/effort level that we inferred
 *
 * The dashboard renders a badge from `kind` next to every number, so nothing
 * estimated can be mistaken for something Kiro actually reported.
 */
export const METRIC_META = {
  credits: {
    kind: 'measured',
    label: '积分消耗',
    unit: 'credit',
    source: 'sessions/*/messages.jsonl -> usage_summary.promptTurnSummaries[].usage',
    note: 'Kiro 自己写入的计费值,浮点精确到小数点后 15 位。',
  },
  turnElapsedMs: {
    kind: 'measured',
    label: '整轮耗时',
    unit: 'ms',
    source: 'usage_summary.elapsedTime',
    note: '包含模型生成 + 工具执行 + 等待,不是纯生成速度。',
  },
  llmCalls: {
    kind: 'measured',
    label: '模型往返次数',
    unit: 'calls',
    source: 'logs/*/kiro.log -> "Sending GenerateAssistantResponse"',
    note: '一轮对话里模型被调用了几次。日志轮转后的旧会话拿不到。',
  },
  ttftMs: {
    kind: 'measured',
    label: '首字延迟 TTFT',
    unit: 'ms',
    source: 'Sending GenerateAssistantResponse -> ChatAgent Processing model response stream',
    note: '请求发出到首个流事件的间隔。思考等级越高这个值越大。',
  },
  genMs: {
    kind: 'measured',
    label: '纯生成时长',
    unit: 'ms',
    source: 'ChatAgent Processing model response stream -> ACPEventAdapter Execution yielded/succeeded',
    note: '流式输出窗口,不含工具执行时间。',
  },
  reasoningMs: {
    kind: 'measured',
    label: '思考流时长',
    unit: 'ms',
    source: 'ACPEventAdapter chunk events with actionType="reasoning"',
    note: '按 chunk 时间戳归因,反映思考 token 的产出时间占比。',
  },
  sayMs: {
    kind: 'measured',
    label: '正文流时长',
    unit: 'ms',
    source: 'ACPEventAdapter chunk events with actionType="say"',
    note: '可见回答文本的产出时间。',
  },
  outputChars: {
    kind: 'measured',
    label: '输出字符数',
    unit: 'chars',
    source: 'messages.jsonl -> assistant.content + tool_call.args(JSON)',
    note: '工具入参也是模型生成的,所以计入输出量。',
  },
  inputChars: {
    kind: 'measured',
    label: '输入负载字符数',
    unit: 'chars',
    source: 'kiro.log -> "Request payload: N chars"',
    note: '每次往返实际发出的完整 payload 大小(含全部历史)。',
  },
  outputCharsPerSec: {
    kind: 'derived',
    label: '输出速度',
    unit: 'chars/s',
    source: 'outputChars / genMs',
    note: '实测字符 ÷ 实测生成窗口。这是本看板最可靠的速度指标。',
  },
  creditsPerTurn: {
    kind: 'derived',
    label: '每轮积分',
    unit: 'credit/turn',
    source: 'credits / turns',
    note: '',
  },
  creditsPerMinute: {
    kind: 'derived',
    label: '积分燃烧速率',
    unit: 'credit/min',
    source: 'credits / turnElapsedMs',
    note: '按实际占用时长算的燃烧速度。',
  },
  estOutputTokens: {
    kind: 'estimated',
    label: '输出 token(估)',
    unit: 'tokens (est)',
    source: 'lib/tokens.mjs: CJK/1.5 + 其他/3.8',
    note: 'Kiro 不把 token 数落盘(只发遥测),所以这是按字符换算的估算值。',
  },
  estTokensPerSec: {
    kind: 'estimated',
    label: '输出速度(估 token/s)',
    unit: 'tokens/s (est)',
    source: 'estOutputTokens / genMs',
    note: '受字符换算比影响,只适合模型之间横向对比,不要当绝对值用。',
  },
  estCreditsPer1kOutputTokens: {
    kind: 'estimated',
    label: '每千输出 token 积分(估)',
    unit: 'credit/1k tok (est)',
    source: 'credits / estOutputTokens * 1000',
    note: '',
  },
  modelAttribution: {
    kind: 'attributed',
    label: '模型归因',
    unit: '',
    source: 'log(精确) 或 session.json(回退)',
    note: '日志在时会用日志里的 modelId;日志已轮转的旧轮次退回会话级设置,可能不准。',
  },
  effortAttribution: {
    kind: 'attributed',
    label: '思考等级归因',
    unit: '',
    source: 'session.json.effortLevel',
    note: 'Kiro 不按轮次记录思考等级,只记会话当前值。会话中途改过等级的话,该会话所有轮次都会被归到最后一次设置。',
  },
};

export const KIND_ORDER = ['measured', 'derived', 'estimated', 'attributed'];

export function metricMeta(name) {
  return METRIC_META[name] ?? { kind: 'unknown', label: name, unit: '', source: '', note: '' };
}
