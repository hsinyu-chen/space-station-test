import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { LLMConfig, LLMProviderConfig, LLMUsageMetadata } from '@hcs/llm-core';
import { CLAUDE_THINKING_LEVELS } from '@hcs/llm-provider-claude';
import { GeminiThinkingLevel } from '@hcs/llm-provider-gemini';
import { LLAMA_REASONING_BUDGETS } from '@hcs/llm-provider-llama-cpp';
import { OPENAI_REASONING_EFFORTS } from '@hcs/llm-provider-openai';
import {
  CHATTER_ASSET, errorText, generateReportMarkdown, NiahAssets, NiahRole, runNiah, summarize, TestResult, TestType, TYPE_LABELS
} from '../src/app/core/niah';
import { ProviderName, PROVIDERS } from '../src/app/core/providers';
import { Language, TEXTS } from '../src/app/core/texts';

interface ProviderUsage {
  about: string;
  /** The option it cannot do without. */
  needs: 'url' | 'key-env';
  thinkingLevels: readonly string[];
  thinkingDefault: string;
  /** The profile settings that stand for a thinking level. */
  thinking: (level: string) => LLMProviderConfig['additionalSettings'];
}

const GEMINI_THINKING_LEVELS: readonly GeminiThinkingLevel[] = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const SERVER_DECIDES = 'what the server does';

const thinkingLevel = (level: string) => ({ thinkingLevel: level });
const thinkingSwitch = (level: string) => (level === 'off' ? { enableThinking: false } : { enableThinking: true, reasoningEffort: level });

const PROVIDER_USAGE: Record<ProviderName, ProviderUsage> = {
  'llama.cpp': {
    about: 'a llama-server (the default provider)', needs: 'url',
    thinkingLevels: ['off', ...Object.keys(LLAMA_REASONING_BUDGETS)], thinkingDefault: 'medium', thinking: thinkingSwitch
  },
  openai: {
    about: 'any Chat Completions server; the URL includes the /v1 of its API', needs: 'url',
    thinkingLevels: ['off', 'low', 'medium', 'high'], thinkingDefault: SERVER_DECIDES,
    thinking: level => ({ ...thinkingSwitch(level), useChatTemplateKwargs: true })
  },
  'openai-responses': {
    about: 'the OpenAI Responses API', needs: 'key-env',
    thinkingLevels: OPENAI_REASONING_EFFORTS, thinkingDefault: SERVER_DECIDES, thinking: thinkingLevel
  },
  gemini: {
    about: 'the Gemini API', needs: 'key-env',
    thinkingLevels: GEMINI_THINKING_LEVELS, thinkingDefault: 'low', thinking: thinkingLevel
  },
  claude: {
    about: 'the Anthropic API', needs: 'key-env',
    thinkingLevels: CLAUDE_THINKING_LEVELS, thinkingDefault: SERVER_DECIDES, thinking: thinkingLevel
  }
};

const PROVIDER_HELP = Object.entries(PROVIDER_USAGE).map(([name, p]) => `  ${name.padEnd(22)} ${p.about}; needs --${p.needs}
                         --thinking ${p.thinkingLevels.join(', ')}; default: ${p.thinkingDefault}`).join('\n');

const HELP = `SpaceStationTest: the needle-in-a-haystack test of the web app, on the command line.

  npm run cli -- --url http://localhost:8080 --context 32k

Target (the model under test)
  --provider NAME        One of the providers below (default llama.cpp)
  --url URL              Server address
  --model ID             Default: what the server has loaded, or the provider's default
  --key-env NAME         Environment variable that holds the API key
  --thinking LEVEL       One of the provider's levels
  --temperature N        Default: the server's

Providers, for the target and the judge
${PROVIDER_HELP}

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
  --json                 Print result.json to stdout instead of the summary. npm prints to stdout as well,
                         unless it is silent: npm run --silent cli -- ... --json
  --help

Progress goes to stderr. Exit code: 0 the run finished; 1 it failed, a request did, or the judge gave no usable
verdict (that question stays unscored and is left out of the averages); 2 wrong options.
`;

const PHASES: Record<string, TestType> = { recall: 'standard', leak: 'leak', reasoning: 'needle' };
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

const findProvider = (name: string) => PROVIDERS.find(p => p.providerName === name);

function participant(options: Options, role: NiahRole): LLMConfig {
  const prefix = role === 'judge' ? 'judge-' : '';
  const read = (name: 'provider' | 'url' | 'model' | 'key-env' | 'thinking' | 'temperature') => options[`${prefix}${name}` as keyof Options] as string | undefined;

  const name = read('provider') ?? 'llama.cpp';
  const instance = findProvider(name);
  if (!instance) throw new UsageError(`--${prefix}provider: "${name}" is not one of ${PROVIDERS.map(p => p.providerName).join(', ')}`);
  const provider = instance.providerName;
  const usage = PROVIDER_USAGE[provider];

  const thinking = read('thinking');
  if (thinking !== undefined && !usage.thinkingLevels.includes(thinking)) {
    throw new UsageError(`--${prefix}thinking: ${provider} takes ${usage.thinkingLevels.join(', ')}`);
  }

  const keyEnv = read('key-env');
  const apiKey = keyEnv ? process.env[keyEnv] : undefined;
  if (keyEnv && !apiKey) throw new UsageError(`--${prefix}key-env: the environment variable ${keyEnv} is not set`);

  const settings: LLMProviderConfig = {
    baseUrl: read('url'),
    apiKey,
    modelId: read('model') ?? (provider === 'llama.cpp' ? undefined : instance.getDefaultModelId()),
    temperature: numberOption(`${prefix}temperature`, read('temperature'), n => n >= 0),
    additionalSettings: thinking === undefined ? {} : usage.thinking(thinking)
  };
  if (!instance.isConfigured(settings)) throw new UsageError(`${provider} needs --${prefix}${usage.needs}`);
  return { id: role, name: role, provider, settings };
}

/** Stops the run when the server cannot be reached or refuses the key, and fills in the model that a llama.cpp server has loaded. */
async function checkServer(config: LLMConfig, context?: number): Promise<void> {
  const { name: role, provider, settings } = config;
  const found = await findProvider(provider)!.probe(settings);
  if (!found.ok) {
    const problem = `${role} ${provider}${settings.baseUrl ? ` at ${settings.baseUrl}` : ''}: ${
      errorText(new Error([found.reason, found.status, found.message].filter(Boolean).join(' ')), config)}`;
    // Every provider but llama.cpp is probed by its model list, which a server can lack and still answer chats.
    if (provider !== 'llama.cpp' && (found.reason === 'http' || found.reason === 'not-this-server')) return log(`could not check ${problem}`);
    throw new Error(problem);
  }
  if (provider !== 'llama.cpp') return;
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
    load(TEXTS[language].needlesAsset), load(TEXTS[language].secretsAsset), load(CHATTER_ASSET)
  ]);
  return { needles, secrets, chatter };
}

function summarizePhases(results: TestResult[]) {
  return Object.fromEntries(Object.entries(PHASES).flatMap(([name, type]) => {
    const summary = summarize(results.filter(r => r.type === type));
    if (summary.questions === 0) return [];
    return [[name, { ...summary, average: summary.average === null ? null : Number(summary.average.toFixed(2)) }]];
  }));
}

const log = (text: string): void => { process.stderr.write(`${text}\n`); };
const publicSettings = ({ provider, settings: { apiKey: _, ...settings } }: LLMConfig) => ({ provider, ...settings });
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
  const stamp = started.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const out = resolve(options.out ?? join(ROOT, 'reports', `${stamp}_${model.replace(/^.*[\\/]/, '').replace(/[^\w.-]+/g, '_')}`));
  await mkdir(out, { recursive: true });
  log(`target ${target.provider} ${model}, judge ${judge ? `${judge.provider} ${judge.settings.modelId}` : 'none'}, context ${context}, seed ${seed}`);

  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort(new Error('Interrupted')));

  let haystack: string[] = [];
  let results: TestResult[] = [];
  const usages: { target?: LLMUsageMetadata; judge?: LLMUsageMetadata }[] = [];
  const seconds: number[] = [];
  const startedAt: number[] = [];
  const reported = new Set<number>();
  let failure: string | undefined;

  const report = (next: TestResult[]) => {
    results = next;
    next.forEach((r, index) => {
      if (r.status === 'fetching') startedAt[index] ??= performance.now();
      const answered = r.status === 'completed' || r.status === 'waiting_score' || r.status === 'unscored';
      if (answered && seconds[index] === undefined) seconds[index] = Number(((performance.now() - startedAt[index]) / 1000).toFixed(1));
      if (!answered || reported.has(index)) return;
      if (r.status === 'waiting_score' && judge) return;
      reported.add(index);
      const usage = usages[index]?.target;
      const speed = usage ? `, in ${usage.prompt} (cached ${usage.cached}), out ${usage.candidates}${usage.completionSpeed ? ` at ${usage.completionSpeed.toFixed(1)}/s` : ''}` : '';
      const verdict = r.status === 'completed' ? `${r.isPass ? 'pass' : 'FAIL'} ${r.score}` : 'not scored';
      log(`[${index + 1}/${next.length}] ${TYPE_LABELS[r.type]}: ${verdict}, ${seconds[index]}s${speed} | ${oneLine(r.answer, 80)}${r.isPass || !r.judgeResult ? '' : ` | ${oneLine(r.judgeResult, 160)}`}`);
    });
  };

  try {
    await runNiah({
      target, judge, contextSize: context, language, types, limit, random: seededRandom(seed), signal: abort.signal,
      getProvider: findProvider,
      loadAssets: () => loadAssets(language),
      events: {
        haystack: lines => { haystack = lines; log(`haystack: ${lines.length} lines`); },
        results: report,
        requestDone: (role, index, usage) => { (usages[index] ??= {})[role] = usage; }
      }
    });
  } catch (error) {
    failure = errorText(error as Error, target, judge);
    log(`stopped: ${failure}`);
  }
  if (results.length === 0) return 1;

  const record = {
    started: started.toISOString(),
    seconds: Math.round((Date.now() - started.getTime()) / 1000),
    ...(failure ? { stopped: failure } : {}),
    context, language, seed,
    target: publicSettings(target),
    judge: judge ? publicSettings(judge) : null,
    summary: summarizePhases(results),
    results: results.map((r, index) => ({ ...r, type: Object.keys(PHASES).find(name => PHASES[name] === r.type), seconds: seconds[index], usage: usages[index] }))
  };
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
  return failure || results.some(r => r.targetFailed || r.status === 'unscored') ? 1 : 0;
}

main().then(
  code => { process.exitCode = code; },
  (error: Error) => {
    log(error instanceof UsageError ? `${error.message}\nSee --help.` : `error: ${error.message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
);
