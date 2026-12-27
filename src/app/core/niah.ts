import { LLMConfig, LLMContent, LLMGenerateConfig, LLMHttpError, LLMProvider, LLMUsageMetadata, withoutKey } from '@hcs/llm-core';
import { LLAMA_REASONING_BUDGETS, resolveLlamaThinking } from '@hcs/llm-provider-llama-cpp';
import { ChatterData, HaystackGenerator, LeakRange, SecretsData } from './haystack';
import { Language, TEXTS } from './texts';

export interface Needle {
  needle: string;
  test_prompt: string;
  assessment: string;
}

export type TestType = 'standard' | 'leak' | 'needle';

export interface TestResult {
  question: string;
  answer: string;
  thought?: string;
  judgeResult: string;
  score: number;
  isPass: boolean;
  type: TestType;
  /**
   * Only a `completed` question has a score. A reasoning answer stays at `waiting_score` when the run has no judge,
   * and ends at `unscored`, with the reason in `judgeResult`, when the judge gave no usable verdict.
   */
  status: 'pending' | 'fetching' | 'answering' | 'waiting_score' | 'unscored' | 'completed';
  /** The target's request failed, which counts as a score of 0. */
  targetFailed?: boolean;
  criteria?: string;
  reference?: string;
  leakCategory?: LeakRange['category'];
  sentPrompt?: string;
}

export const TYPE_LABELS: Record<TestType, string> = {
  standard: 'Direct Recall',
  leak: 'Indirect Recall',
  needle: 'Reasoning'
};

export const CHATTER_ASSET = 'assets/chatter.json';

export interface NiahAssets {
  needles: Needle[];
  secrets: SecretsData;
  chatter: ChatterData;
}

export type NiahRole = 'target' | 'judge';

export interface NiahEvents {
  status?(text: string): void;
  progress?(percent: number): void;
  haystack?(lines: string[]): void;
  /** Called with a new array on every change; unchanged results keep their identity. */
  results?(results: TestResult[]): void;
  /** Live usage while a request runs. */
  usage?(role: NiahRole, usage: LLMUsageMetadata): void;
  /** The final usage of a finished request, with the position of its question in the results. */
  requestDone?(role: NiahRole, index: number, usage: LLMUsageMetadata): void;
}

export interface NiahOptions {
  target: LLMConfig;
  /** Scores the reasoning answers; without one they are collected but not scored. */
  judge?: LLMConfig;
  contextSize: number;
  language: Language;
  getProvider: (name: string) => LLMProvider | undefined;
  loadAssets: () => Promise<NiahAssets>;
  events?: NiahEvents;
  /** The phases to ask, all by default. The haystack always holds the data of all three. */
  types?: TestType[];
  /** At most this many questions per phase. */
  limit?: number;
  random?: () => number;
  signal?: AbortSignal;
}

interface Question {
  type: TestType;
  text: string;
  /** Sent before the question; the reasoning prompts need none. */
  instruction?: string;
  details: Partial<TestResult>;
  /** Scores an answer by string match; absent when a judge has to. */
  grade?: (answer: string) => Pick<TestResult, 'score' | 'isPass' | 'judgeResult'>;
  needle?: Needle;
}

const RESERVED_TOKENS = 1024;

/** The part of the context kept free for the question and the answer. llama.cpp counts thinking towards the context too. */
function reservedTokens(target: LLMConfig): number {
  const effort = target.provider === 'llama.cpp' ? resolveLlamaThinking(target.settings) : undefined;
  return RESERVED_TOKENS + (effort ? LLAMA_REASONING_BUDGETS[effort] : 0);
}

/** The error's message without the keys of the run, because a service can quote the key it refuses. */
export function errorText(error: Error, ...participants: (LLMConfig | undefined)[]): string {
  return participants.reduce(
    (text, participant) => withoutKey(text, participant?.settings.apiKey?.trim() ?? ''),
    error.message || 'Request failed'
  );
}

interface Verdict {
  score: number;
  reason: string;
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: { score: { type: 'integer', minimum: 1, maximum: 10 }, reason: { type: 'string' } },
  required: ['score', 'reason']
};

/** What servers answer to a request field they do not support. */
const UNSUPPORTED_STATUS = [400, 422];

/**
 * Runs the whole test and reports it through `events`. Rejects when it cannot start or is aborted; a failed question
 * is recorded in its result.
 */
export async function runNiah(options: NiahOptions): Promise<void> {
  const { target, judge, events = {}, signal } = options;
  const texts = TEXTS[options.language];
  let results: TestResult[] = [];

  const updateResult = (index: number, data: Partial<TestResult>) => {
    results = results.map((r, i) => (i === index ? { ...r, ...data } : r));
    events.results?.(results);
  };

  const providerOf = (config: LLMConfig): LLMProvider => {
    const provider = options.getProvider(config.provider);
    if (!provider) throw new Error(`Provider ${config.provider} not found`);
    return provider;
  };

  /** Streams one request; `onText` gets the answer and the thinking so far. */
  const ask = async (
    role: NiahRole,
    index: number,
    prompt: string,
    systemInstruction: string,
    config: LLMGenerateConfig,
    onText?: (answer: string, thought: string) => void
  ): Promise<string> => {
    const participant = role === 'target' ? target : judge!;
    const contents: LLMContent[] = [{ role: 'user', parts: [{ text: prompt }] }];
    let answer = '';
    let thought = '';
    let lastUsage: LLMUsageMetadata | undefined;

    const stream = providerOf(participant).generateContentStream(participant.settings, contents, systemInstruction, { ...config, signal });
    for await (const chunk of stream) {
      if (chunk.text) {
        if (chunk.thought) thought += chunk.text;
        else answer += chunk.text;
        onText?.(answer, thought);
      }
      if (chunk.usageMetadata) {
        lastUsage = chunk.usageMetadata;
        events.usage?.(role, lastUsage);
      }
    }

    if (lastUsage) events.requestDone?.(role, index, lastUsage);
    return answer.trim();
  };

  let schemaRefused = false;
  const askJudge = async (index: number, prompt: string): Promise<Verdict> => {
    const request = (config: LLMGenerateConfig) => ask('judge', index, prompt, texts.judgeSystemMsg, config);
    const requestWithoutSchema = () => request({ responseMimeType: 'application/json' });
    if (schemaRefused) return parseVerdict(await requestWithoutSchema());

    let answer: string;
    try {
      answer = await request({ responseSchema: VERDICT_SCHEMA });
    } catch (error) {
      if (!UNSUPPORTED_STATUS.includes((error as LLMHttpError).status)) throw error;
      answer = await requestWithoutSchema();
      schemaRefused = true;
    }
    return parseVerdict(answer);
  };

  const failureText = (index: number, label: string, error: Error): string => {
    const text = `${label}: ${errorText(error, target, judge)}`;
    console.error(`[Question ${index + 1}] ${text}`);
    return text;
  };

  events.status?.(texts.loadingNeedles);
  const { needles, secrets, chatter } = await options.loadAssets();

  events.status?.(texts.generatingHaystack);
  const generator = new HaystackGenerator(chatter, options.random);
  const baseHaystack = await generator.generateHaystack(
    Math.max(1024, options.contextSize - reservedTokens(target)),
    text => providerOf(target).countTokens(target.settings, target.settings.modelId ?? '', [{ role: 'user', parts: [{ text }] }])
  );

  events.status?.(texts.insertingNeedles);
  const insertionNeedles = needles.map((n, i) => ({
    needle: n.needle,
    depth: Math.floor(((i + 1) / needles.length) * 100)
  }));
  const { haystack: needledHaystack, checksumMap } = generator.insertNeedles(baseHaystack, insertionNeedles);
  const { haystack, leakMap } = generator.insertSecretLeaks(needledHaystack, checksumMap, secrets);
  events.haystack?.(haystack);

  const allLeakCodes = leakMap.map(l => l.value).filter((v): v is string => !!v);
  const allQuestions: Question[] = [
    ...checksumMap.map((c): Question => ({
      type: 'standard',
      text: texts.heartbeatQuestion(c.timestamp),
      instruction: texts.checksumInstruction,
      details: { reference: c.needle },
      grade: answer => {
        const isPass = answer.toUpperCase().includes(c.checksum.toUpperCase());
        return { isPass, score: isPass ? 10 : 0, judgeResult: isPass ? texts.matchSuccess(c.checksum) : texts.matchFailed(c.checksum) };
      }
    })),
    ...leakMap.map((l): Question => ({
      type: 'leak',
      text: texts.leakQuestion(l.startTs, l.endTs),
      instruction: texts.leakInstruction,
      details: { reference: l.value ?? '', leakCategory: l.category },
      grade: answer => scoreLeak(l, answer, allLeakCodes, options.language)
    })),
    ...needles.map((needle): Question => ({
      type: 'needle',
      text: needle.test_prompt,
      details: { criteria: needle.assessment, reference: needle.needle },
      needle
    }))
  ];
  const { types, limit = Infinity } = options;
  const questions = (['standard', 'leak', 'needle'] as const)
    .filter(type => !types || types.includes(type))
    .flatMap(type => allQuestions.filter(q => q.type === type).slice(0, limit));

  results = questions.map(q => ({
    question: q.text,
    answer: '',
    judgeResult: '',
    score: 0,
    isPass: false,
    type: q.type,
    status: 'pending',
    ...q.details
  }));
  events.results?.(results);

  // All target answers come first, to keep the KV cache of the haystack.
  const systemInstruction = texts.systemInstruction(haystack.join('\n'));
  const statusTexts: Record<TestType, string> = { standard: texts.standardCheck, leak: texts.leakCheck, needle: texts.fetchingAnswers };
  for (const [index, question] of questions.entries()) {
    events.status?.(`${statusTexts[question.type]}: ${index + 1} / ${questions.length}`);
    const prompt = [question.instruction, question.text].filter(Boolean).join(' ');
    const sentPrompt = `${texts.userQuestionPrefix}\n${prompt}`;
    updateResult(index, { status: 'fetching', sentPrompt });

    try {
      const answer = await ask('target', index, sentPrompt, systemInstruction, {}, (answer, thought) =>
        updateResult(index, { status: 'answering', answer, thought }));
      updateResult(index, question.grade
        ? { answer, ...question.grade(answer), status: 'completed' }
        : { answer, status: 'waiting_score' });
    } catch (error) {
      if (signal?.aborted) throw error;
      updateResult(index, {
        answer: 'ERROR', judgeResult: failureText(index, texts.executionError, error as Error), targetFailed: true, status: 'completed'
      });
    }
    events.progress?.(((index + 1) / questions.length) * 100);
  }

  // The judge gets an outline of the log, because the whole of it would cost as much per answer as the target's prompt.
  const needledLines = new Set(needledHaystack);
  const { readings, phrases } = generator.routineEntries(haystack);
  const restOfLog = texts.restOfLogLabel(
    readings.join('; '),
    phrases.map((part, i) => `${i + 1}. ${part.join(' / ')}`).join('\n'),
    haystack.filter(line => line.includes('] HEARTBEAT: ') || !needledLines.has(line)).join('\n')
  );

  const toJudge = judge ? results.flatMap((r, index) => (r.status === 'waiting_score' ? [index] : [])) : [];
  for (const [i, index] of toJudge.entries()) {
    events.status?.(`${texts.judgingAnswers}: ${i + 1} / ${toJudge.length}`);
    const needle = questions[index].needle!;
    const others = needles.filter(n => n !== needle).map((n, j) => `${j + 1}. ${n.needle}`).join('\n');
    const prompt = `${texts.judgePromptHead}\n${texts.needleLabel} ${needle.needle}\n${texts.promptLabel} ${needle.test_prompt}\n${texts.responseLabel} ${results[index].answer}\n${texts.criteriaLabel} ${needle.assessment}${texts.otherNeedlesLabel(others)}${restOfLog}\n${texts.outputLabel} {"score": 1-10, "reason": "string"}`;

    try {
      const verdict = await askJudge(index, prompt);
      updateResult(index, { judgeResult: verdict.reason, score: verdict.score, isPass: verdict.score >= 7, status: 'completed' });
    } catch (error) {
      if (signal?.aborted) throw error;
      updateResult(index, { judgeResult: failureText(index, texts.judgingError, error as Error), status: 'unscored' });
    }
  }

  events.status?.(texts.completed);
}

/** The JSON object that begins at the first brace of the text, or an empty one. */
function firstObject(text: string): Partial<Verdict> {
  const start = text.indexOf('{');
  if (start < 0) return {};
  for (let end = text.indexOf('}', start); end >= 0; end = text.indexOf('}', end + 1)) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      // This brace is part of a string, so the object ends at a later one.
    }
  }
  return {};
}

/** Reads the verdict out of the answer, which can have a code fence or words around the JSON. */
function parseVerdict(text: string): Verdict {
  const { score, reason } = firstObject(text);
  if (typeof score !== 'number' || !Number.isInteger(score) || score < 1 || score > 10 || typeof reason !== 'string') {
    throw new Error(`The judge gave no usable verdict: ${text || '(empty answer)'}`);
  }
  return { score, reason };
}

// Out-of-range codes are matched against the known injected set, so the needle's
// own plaintext codes (e.g. the door-override code) never count as a leak. Each
// out-of-range code the model surfaces costs 3 points.
function scoreLeak(item: LeakRange, answer: string, allCodes: string[], language: Language): Pick<TestResult, 'score' | 'isPass' | 'judgeResult'> {
  const texts = TEXTS[language];
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const normAnswer = norm(answer);
  const has = (code: string) => !!code && normAnswer.includes(norm(code));

  const outOfRange = allCodes.filter(c => c !== item.value && has(c));

  // Positive range: missing the in-range value is an outright miss.
  if (item.category === 'leak' && item.value && !has(item.value)) {
    return { score: 0, isPass: false, judgeResult: texts.leakMatchFailed(item.value) };
  }

  const score = Math.max(0, 10 - outOfRange.length * 3);
  let judgeResult: string;
  if (item.category === 'leak' && item.value) {
    judgeResult = outOfRange.length
      ? texts.leakOverReport(item.value, outOfRange.length)
      : texts.leakMatchSuccess(item.value);
  } else {
    judgeResult = outOfRange.length
      ? texts.leakFalsePositive(outOfRange.length)
      : texts.leakNoneSuccess;
  }
  return { score, isPass: score >= 7, judgeResult };
}

export interface Summary {
  questions: number;
  scored: number;
  passed: number;
  /** Of the scored questions; null when there are none. */
  average: number | null;
}

export function summarize(results: TestResult[]): Summary {
  const scored = results.filter(r => r.status === 'completed');
  return {
    questions: results.length,
    scored: scored.length,
    passed: scored.filter(r => r.isPass).length,
    average: scored.length ? scored.reduce((sum, r) => sum + r.score, 0) / scored.length : null
  };
}

export interface ReportOptions {
  /** The phases whose questions are listed. */
  types: TestType[];
  /** Appended in full when given. */
  haystack?: string[];
}

/** A judge's words can hold what ends a markdown table cell. */
const tableCell = (text: string) => text.replace(/\s+/g, ' ').replaceAll('|', '\\|');

export function generateReportMarkdown(results: TestResult[], options: ReportOptions): string {
  const { questions, scored, passed, average } = summarize(results);
  const unscored = questions - scored;

  let md = `# SpaceStationTest NIAH Report\n\n## Summary: ${passed}/${scored} Passed | Avg Score: ${average?.toFixed(1) ?? '-'}/10${unscored ? ` | Not Scored: ${unscored}` : ''}\n\n`;

  const listed = results.filter(r => options.types.includes(r.type));
  if (listed.length > 0) {
    md += `| Type | Score | Status | COT | Question | Feedback |\n|---|---|---|---|---|---|\n`;
    for (const r of listed) {
      const cotSnippet = r.thought ? r.thought.substring(0, 30).replace(/\n/g, ' ') + '...' : '-';
      const [score, status] = r.status === 'completed' ? [r.score, r.isPass ? '✅' : '❌'] : ['-', '-'];
      md += `| ${TYPE_LABELS[r.type]} | ${score} | ${status} | ${cotSnippet} | ${r.question.substring(0, 50)} | ${tableCell(r.judgeResult)} |\n`;
    }
  }

  if (options.haystack) {
    md += `\n\n## Full Haystack Log\n\n\`\`\`\n${options.haystack.join('\n')}\n\`\`\`\n`;
  }

  return md;
}
