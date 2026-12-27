import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { LLMConfig, LLMProvider, LLMProviderConfig, LLMUsageMetadata } from '@hcs/llm-core';
import { GeminiProvider } from '@hcs/llm-provider-gemini';
import { LlamaCppProvider } from '@hcs/llm-provider-llama-cpp';
import { OpenAIProvider } from '@hcs/llm-provider-openai';
import { generateReportMarkdown, NiahAssets, NiahRole, runNiah, TestResult, TestType, TYPE_LABELS } from '../src/app/core/niah';
import { Language, TEXTS } from '../src/app/core/texts';

const HELP = `SpaceStationTest: the needle-in-a-haystack test of the web app, on the command line.

  npm run cli -- --url http://localhost:8080 --context 32k

Target (the model under test)
  --provider NAME        llama.cpp (default), openai (any Chat Completions server) or gemini
  --url URL              Server address; openai needs the /v1 of its API
  --model ID             Default: what the server has loaded, or the provider's default
  --key-env NAME         Environment variable that holds the API key
  --thinking LEVEL       off, low, medium or high (gemini: minimal, low, medium, high, xhigh)
                         Default: llama.cpp medium, gemini low, openai what the server does
  --temperature N        Default: the server's

Judge (scores the reasoning answers 1-10; without one they are saved unscored, with their criteria)
  --judge-provider, --judge-url, --judge-model, --judge-key-env, --judge-thinking, --judge-temperature

Test
  --context SIZE         Tokens, such as 32000, 32k or 1m (default 32k)
  --lang en|zh           Language of the questions (default en)
  --phases LIST          Of recall,leak,reasoning (default all); the haystack is the same either way
  --limit N              At most N questions per phase
  --seed N               The same seed and token count give the same haystack (default random)

Output
  --out DIR              Default reports/<time>_<model>; gets report.md, result.json and haystack.log
  --json                 Print result.json to stdout instead of the summary
  --help

Progress goes to stderr. Exit code: 0 the run finished, 1 it failed or a request did, 2 wrong options.
`;

const PHASES: Record<string, TestType> = { recall: 'standard', leak: 'leak', reasoning: 'needle' };
const PROVIDERS = new Map<string, LLMProvider>(
  [new LlamaCppProvider(), new OpenAIProvider(), new GeminiProvider()].map(p => [p.providerName, p])
);
const ROOT = fileURLToPath(new URL('..', import.meta.url));

class UsageError extends Error {}

function parseOptions() {
  try {
    return parseArgs({
      options: {
        provider: { type: 'string' }, url: { type: 'string' }, model: { type: 'string' }, 'key-env': { type: 'string' },
        thinking: { type: 'string' }, temperature: { type: 'string' },
        'judge-provider': { type: 'string' }, 'judge-url': { type: 'string' }, 'judge-model': { type: 'string' }, 'judge-key-env': { type: 'string' },
        'judge-thinking': { type: 'string' }, 'judge-temperature': { type: 'string' },
        context: { type: 'string', default: '32k' }, lang: { type: 'string', default: 'en' }, phases: { type: 'string' },
        limit: { type: 'string' }, seed: { type: 'string' },
        out: { type: 'string' }, json: { type: 'boolean', default: false }, help: { type: 'boolean', default: false }
      }
    }).values;
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

type Options = ReturnType<typeof parseOptions>;

function numberOption(name: string, text: string | undefined, valid: (n: number) => boolean): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (text.trim() === '' || !valid(value)) throw new UsageError(`--${name}: "${text}" is not a valid number`);
  return value;
}

function contextSize(text: string): number {
  const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(text.trim());
  const size = match ? Math.round(Number(match[1]) * { '': 1, k: 1000, m: 1_000_000 }[match[2].toLowerCase()]!) : 0;
  if (size < 4000) throw new UsageError(`--context: "${text}" is not a size of at least 4000 tokens`);
  return size;
}

/** The provider's own settings for `--thinking`. */
function thinkingSettings(provider: string, level: string | undefined, option: string): LLMProviderConfig['additionalSettings'] {
  if (level === undefined) return {};
  const levels = provider === 'gemini' ? ['minimal', 'low', 'medium', 'high', 'xhigh'] : ['off', 'low', 'medium', 'high'];
  if (!levels.includes(level)) throw new UsageError(`--${option}: ${provider} takes ${levels.join(', ')}`);
  if (provider === 'gemini') return { thinkingLevel: level };
  return {
    enableThinking: level !== 'off',
    ...(level !== 'off' ? { reasoningEffort: level } : {}),
    ...(provider === 'openai' ? { useChatTemplateKwargs: true } : {})
  };
}

function participant(options: Options, role: NiahRole): LLMConfig {
  const prefix = role === 'judge' ? 'judge-' : '';
  const read = (name: 'provider' | 'url' | 'model' | 'key-env' | 'thinking' | 'temperature') => options[`${prefix}${name}` as keyof Options] as string | undefined;

  const provider = read('provider') ?? 'llama.cpp';
  const instance = PROVIDERS.get(provider);
  if (!instance) throw new UsageError(`--${prefix}provider: "${provider}" is not one of ${[...PROVIDERS.keys()].join(', ')}`);

  const keyEnv = read('key-env');
  const apiKey = keyEnv ? process.env[keyEnv] : undefined;
  if (keyEnv && !apiKey) throw new UsageError(`--${prefix}key-env: the environment variable ${keyEnv} is not set`);

  const settings: LLMProviderConfig = {
    baseUrl: read('url'),
    apiKey,
    modelId: read('model') ?? (provider === 'llama.cpp' ? undefined : instance.getDefaultModelId()),
    temperature: numberOption(`${prefix}temperature`, read('temperature'), n => n >= 0),
    additionalSettings: thinkingSettings(provider, read('thinking'), `${prefix}thinking`)
  };
  if (!instance.isConfigured(settings)) throw new UsageError(`${provider} needs ${provider === 'gemini' ? `--${prefix}key-env` : `--${prefix}url`}`);
  return { id: role, name: role, provider, settings };
}

/** Checks a llama.cpp server before the run and fills in the model it has loaded. Other services only answer a real request. */
async function checkServer(config: LLMConfig, context?: number): Promise<void> {
  if (config.provider !== 'llama.cpp') return;
  const found = await PROVIDERS.get(config.provider)!.probe!(config.settings);
  if (!found.ok) throw new Error(`${config.settings.baseUrl}: ${found.reason}${found.status ? ` ${found.status}` : ''} ${found.message ?? ''}`.trim());
  const [model] = found.models;
  config.settings.modelId ??= model.id;
  if (context && model.contextSize && context > model.contextSize) {
    throw new UsageError(`--context: ${context} is more than the ${model.contextSize} tokens the server has`);
  }
}

/** A seeded generator (mulberry32) in place of `Math.random`. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

async function loadAssets(language: Language): Promise<NiahAssets> {
  const load = async (path: string) => JSON.parse(await readFile(join(ROOT, 'public', path), 'utf8'));
  const [needles, secrets, chatter] = await Promise.all([
    load(TEXTS[language].needlesAsset), load(TEXTS[language].secretsAsset), load('assets/chatter.json')
  ]);
  return { needles, secrets, chatter };
}

function summarize(results: TestResult[]) {
  return Object.fromEntries(Object.entries(PHASES).flatMap(([name, type]) => {
    const all = results.filter(r => r.type === type);
    if (all.length === 0) return [];
    const scored = all.filter(r => r.status === 'completed');
    const average = scored.length ? Number((scored.reduce((sum, r) => sum + r.score, 0) / scored.length).toFixed(2)) : null;
    return [[name, { questions: all.length, scored: scored.length, passed: scored.filter(r => r.isPass).length, average }]];
  }));
}

const log = (text: string) => process.stderr.write(`${text}\n`);
const withoutKey = ({ provider, settings: { apiKey: _, ...settings } }: LLMConfig) => ({ provider, ...settings });
const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

async function main(): Promise<number> {
  const options = parseOptions();
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const context = contextSize(options.context);
  if (options.lang !== 'en' && options.lang !== 'zh') throw new UsageError('--lang takes en or zh');
  const language: Language = options.lang;
  const types = options.phases?.split(',').map(name => {
    const type = PHASES[name.trim()];
    if (!type) throw new UsageError(`--phases: "${name}" is not one of ${Object.keys(PHASES).join(', ')}`);
    return type;
  });
  const limit = numberOption('limit', options.limit, n => Number.isInteger(n) && n > 0);
  const seed = numberOption('seed', options.seed, n => Number.isInteger(n) && n >= 0 && n < 2 ** 32) ?? Math.floor(Math.random() * 2 ** 32);
  const target = participant(options, 'target');
  const judge = Object.keys(options).some(name => name.startsWith('judge-')) ? participant(options, 'judge') : undefined;

  await Promise.all([checkServer(target, context), judge && checkServer(judge)]);

  const started = new Date();
  const model = target.settings.modelId ?? target.provider;
  log(`target ${target.provider} ${model}, judge ${judge ? `${judge.provider} ${judge.settings.modelId}` : 'none'}, context ${context}, seed ${seed}`);

  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort(new Error('Interrupted')));

  let haystack: string[] = [];
  let results: TestResult[] = [];
  const usages: { target?: LLMUsageMetadata; judge?: LLMUsageMetadata }[] = [];
  const seconds: number[] = [];
  const startedAt: number[] = [];
  const reported = new Set<number>();
  let failure: Error | undefined;

  /** One line for each question that has just been answered or scored. */
  const report = (next: TestResult[]) => {
    results = next;
    next.forEach((r, index) => {
      if (r.status === 'fetching') startedAt[index] ??= performance.now();
      const answered = r.status === 'completed' || r.status === 'waiting_score';
      if (answered && seconds[index] === undefined) seconds[index] = Number(((performance.now() - startedAt[index]) / 1000).toFixed(1));
      if (!answered || reported.has(index)) return;
      if (r.status === 'waiting_score' && judge) return;
      reported.add(index);
      const usage = usages[index]?.target;
      const speed = usage ? `, in ${usage.prompt} (cached ${usage.cached}), out ${usage.candidates}${usage.completionSpeed ? ` at ${usage.completionSpeed.toFixed(1)}/s` : ''}` : '';
      const verdict = r.status === 'completed' ? `${r.isPass ? 'pass' : 'FAIL'} ${r.score}` : 'not scored';
      log(`[${index + 1}/${next.length}] ${TYPE_LABELS[r.type]}: ${verdict}, ${seconds[index]}s${speed} | ${oneLine(r.answer, 80)}${r.isPass || r.status !== 'completed' ? '' : ` | ${oneLine(r.judgeResult, 160)}`}`);
    });
  };

  try {
    await runNiah({
      target, judge, contextSize: context, language, types, limit, random: seededRandom(seed), signal: abort.signal,
      getProvider: name => PROVIDERS.get(name),
      loadAssets: () => loadAssets(language),
      events: {
        haystack: lines => { haystack = lines; log(`haystack: ${lines.length} lines`); },
        results: report,
        requestDone: (role, index, usage) => { (usages[index] ??= {})[role] = usage; }
      }
    });
  } catch (error) {
    failure = error as Error;
    log(`stopped: ${failure.message}`);
  }
  if (results.length === 0) return 1;

  const record = {
    started: started.toISOString(),
    seconds: Math.round((Date.now() - started.getTime()) / 1000),
    ...(failure ? { stopped: failure.message } : {}),
    context, language, seed,
    target: withoutKey(target),
    judge: judge ? withoutKey(judge) : null,
    summary: summarize(results),
    results: results.map((r, index) => ({ ...r, type: Object.keys(PHASES).find(name => PHASES[name] === r.type), seconds: seconds[index], usage: usages[index] }))
  };
  const stamp = started.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const out = resolve(options.out ?? join(ROOT, 'reports', `${stamp}_${model.replace(/^.*[\\/]/, '').replace(/[^\w.-]+/g, '_')}`));
  await mkdir(out, { recursive: true });
  await Promise.all([
    writeFile(join(out, 'result.json'), JSON.stringify(record, null, 2)),
    writeFile(join(out, 'report.md'), generateReportMarkdown(results, { types: Object.values(PHASES) })),
    writeFile(join(out, 'haystack.log'), haystack.join('\n'))
  ]);

  if (options.json) process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
  else {
    for (const [name, s] of Object.entries(record.summary)) {
      process.stdout.write(`${name}: ${s.scored ? `${s.passed}/${s.scored} passed, average ${s.average}` : ''}${s.scored < s.questions ? `${s.scored ? ', ' : ''}${s.questions - s.scored} not scored` : ''}\n`);
    }
    process.stdout.write(`${out}\n`);
  }
  const { executionError, judgingError } = TEXTS[language];
  return failure || results.some(r => r.judgeResult.startsWith(executionError) || r.judgeResult.startsWith(judgingError)) ? 1 : 0;
}

main().then(
  code => { process.exitCode = code; },
  (error: Error) => {
    log(error instanceof UsageError ? `${error.message}\nSee --help.` : `error: ${error.message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
);
