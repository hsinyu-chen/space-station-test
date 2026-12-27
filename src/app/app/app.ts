import { ChangeDetectionStrategy, Component, inject, OnInit, signal, Type } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { LLMProviderRegistry } from '@hcs/llm-core';
import { ClaudeConfigComponent } from '@hcs/llm-angular-ui-claude';
import { GeminiConfigComponent } from '@hcs/llm-angular-ui-gemini';
import { LlamaConfigComponent } from '@hcs/llm-angular-ui-llama-cpp';
import { OpenAIConfigComponent, OpenAIResponsesConfigComponent } from '@hcs/llm-angular-ui-openai';

import { ProviderName, PROVIDERS } from '../core/providers';
import { TitleBarComponent } from '../components/title-bar/title-bar.component';
import { TestRunnerComponent } from '../components/test-runner/test-runner.component';
import { ModalComponent } from '../components/modal/modal.component';

const SETTINGS_FORMS: Record<ProviderName, Type<object>> = {
  gemini: GeminiConfigComponent,
  openai: OpenAIConfigComponent,
  'openai-responses': OpenAIResponsesConfigComponent,
  'llama.cpp': LlamaConfigComponent,
  claude: ClaudeConfigComponent
};

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, TitleBarComponent, TestRunnerComponent, ModalComponent],
  templateUrl: './app.html',
  styleUrl: './app.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class App implements OnInit {
  private registry = inject(LLMProviderRegistry);
  protected readonly title = signal('SpaceStationTest');

  ngOnInit() {
    console.log('--- SpaceStationTest Initializing ---');

    for (const provider of PROVIDERS) {
      this.registry.register(provider);
      this.registry.registerUIComponent(provider.settingsComponentId, SETTINGS_FORMS[provider.providerName]);
    }

    console.log('Registered providers:', this.registry.listProviders());
  }
}
