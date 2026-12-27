import { ClaudeProvider } from '@hcs/llm-provider-claude';
import { GeminiProvider } from '@hcs/llm-provider-gemini';
import { LlamaCppProvider } from '@hcs/llm-provider-llama-cpp';
import { OpenAIProvider, OpenAIResponsesProvider } from '@hcs/llm-provider-openai';

/** Every provider the web app and the CLI offer, for the target and the judge. */
export const PROVIDERS = [
  new GeminiProvider(),
  new OpenAIProvider(),
  new OpenAIResponsesProvider(),
  new LlamaCppProvider(),
  new ClaudeProvider()
] as const;

export type ProviderName = typeof PROVIDERS[number]['providerName'];
