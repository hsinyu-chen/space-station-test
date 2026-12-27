import { inject, Injectable, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { LLMConfig, LLMManager, LLMUsageMetadata } from '@hcs/llm-core';
import { firstValueFrom } from 'rxjs';
import { ChatterData, SecretsData } from '../core/haystack';
import { generateReportMarkdown, Needle, NiahAssets, ReportOptions, runNiah, TestResult } from '../core/niah';
import { Language, TEXTS } from '../core/texts';
import { ModalService } from './modal.service';

const NO_USAGE = { prompt: 0, cached: 0, candidates: 0 };

/** Runs the test in the browser and holds its state for the components. */
@Injectable({
  providedIn: 'root'
})
export class NiahService {
  private http = inject(HttpClient);
  private llmManager = inject(LLMManager);
  private modalService = inject(ModalService);

  readonly isTesting = signal(false);
  readonly currentProgress = signal(0);
  readonly currentStatus = signal('');
  readonly targetUsage = signal<LLMUsageMetadata | undefined>(undefined);
  readonly judgeUsage = signal<LLMUsageMetadata | undefined>(undefined);
  readonly targetTotalUsage = signal(NO_USAGE);
  readonly judgeTotalUsage = signal(NO_USAGE);
  readonly results = signal<TestResult[]>([]);
  readonly lastHaystack = signal<string[]>([]);

  async runTest(target: LLMConfig, judge: LLMConfig, contextSize: number, language: Language = 'en') {
    this.targetUsage.set(undefined);
    this.judgeUsage.set(undefined);
    this.targetTotalUsage.set(NO_USAGE);
    this.judgeTotalUsage.set(NO_USAGE);
    this.currentProgress.set(0);
    this.results.set([]);
    this.isTesting.set(true);

    try {
      await runNiah({
        target,
        judge,
        contextSize,
        language,
        getProvider: name => this.llmManager.getProvider(name),
        loadAssets: () => this.loadAssets(language),
        events: {
          status: text => this.currentStatus.set(text),
          progress: percent => this.currentProgress.set(percent),
          haystack: lines => this.lastHaystack.set(lines),
          results: results => this.results.set(results),
          usage: (role, usage) => (role === 'target' ? this.targetUsage : this.judgeUsage).set(usage),
          requestDone: (role, _, usage) => (role === 'target' ? this.targetTotalUsage : this.judgeTotalUsage).update(total => ({
            prompt: total.prompt + usage.prompt,
            cached: total.cached + usage.cached,
            candidates: total.candidates + usage.candidates
          }))
        }
      });
    } catch (error) {
      console.error('NIAH Test Error:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.currentStatus.set(`Error: ${message}`);
      this.modalService.show(TEXTS[language].testFailed(message), TEXTS[language].executionFailed);
    } finally {
      this.isTesting.set(false);
    }
  }

  generateReportMarkdown(options: ReportOptions): string {
    return generateReportMarkdown(this.results(), options);
  }

  private async loadAssets(language: Language): Promise<NiahAssets> {
    const load = <T>(path: string) => firstValueFrom(this.http.get<T>(path));
    const [needles, secrets, chatter] = await Promise.all([
      load<Needle[]>(TEXTS[language].needlesAsset),
      load<SecretsData>(TEXTS[language].secretsAsset).catch((error): SecretsData => {
        console.error('Failed to load secrets data; skipping leak-detection phase.', error);
        return { leaks: [], decoys: [] };
      }),
      load<ChatterData>('assets/chatter.json')
    ]);
    return { needles, secrets, chatter };
  }
}
