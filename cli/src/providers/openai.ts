// Sends prompts to OpenAI and OpenAI-compatible chat APIs and maps the replies to the shared AI provider interface.
import OpenAI from 'openai';
import { tokenCounter } from './token-counter';
import { DEFAULT_MODELS, chatPricing, modelRegistry } from './model-registry';
import {
  AIProvider,
  AIMessage,
  AIResponse,
  ChatOptions,
  ProviderCapabilities,
  CostEstimate
} from './base';

export interface OpenAICompatibleProfile {
  providerName: string;
  defaultModel?: string;
  defaultEmbeddingModel?: string;
  capabilities: ProviderCapabilities;
  // USD per 1M tokens. A profile that sets the `pricing` key (even to undefined) skips the model registry.
  pricing?: {
    chat: {
      input: number;
      output: number;
    };
    embeddings?: {
      input: number;
    };
  };
  modelPricing?: Record<string, { input: number; output: number }>;
}

const OPENAI_PROFILE: OpenAICompatibleProfile = {
  providerName: 'OpenAI',
  defaultModel: DEFAULT_MODELS.openai,
  defaultEmbeddingModel: 'text-embedding-3-small',
  capabilities: {
    supportsChat: true,
    supportsEmbeddings: true,
    supportsStreaming: true,
    maxContextTokens: 128000,
    embeddingDimensions: 1536,
  },
};

// GPT-5 and GPT-6 ids get max_completion_tokens (max_tokens is deprecated, and reasoning tokens count toward the
// new limit) and no temperature (GPT-6 rejects it at its default effort). Sources: developers.openai.com chat API
// reference and GPT-6 guide. Bare ids only: OpenRouter/LM Studio ids such as `openai/gpt-6` don't match.
const GPT_5_OR_6_MODEL = /^gpt-[56]/;

function requestLimits(model: string, temperature?: number, maxTokens?: number) {
  if (GPT_5_OR_6_MODEL.test(model)) {
    // Reasoning tokens count toward max_completion_tokens, so the default leaves room for the answer.
    return { max_completion_tokens: maxTokens || 16000 };
  }
  return { temperature: temperature ?? 0.7, max_tokens: maxTokens || 4000 };
}

export class OpenAIProvider extends AIProvider {
  private client: OpenAI;
  private defaultModel: string = DEFAULT_MODELS.openai;
  private defaultEmbeddingModel = 'text-embedding-3-small';
  private profile: OpenAICompatibleProfile;
  private registryPricing: boolean;

  constructor(
    apiKey?: string,
    model?: string,
    apiEndpoint?: string,
    providerName: string = 'OpenAI',
    profile?: Partial<OpenAICompatibleProfile>
  ) {
    super(apiKey, apiEndpoint);
    this.registryPricing = !Object.prototype.hasOwnProperty.call(
      profile || {},
      'pricing'
    );
    this.profile = {
      ...OPENAI_PROFILE,
      ...profile,
      providerName: profile?.providerName || providerName,
      capabilities: {
        ...OPENAI_PROFILE.capabilities,
        ...profile?.capabilities,
      },
    };
    this.defaultModel = this.profile.defaultModel || this.defaultModel;
    this.defaultEmbeddingModel =
      this.profile.defaultEmbeddingModel || this.defaultEmbeddingModel;
    this.client = new OpenAI({
      apiKey: apiKey || process.env.OPENAI_API_KEY,
      baseURL: apiEndpoint,
      fetch: (url, init) => globalThis.fetch(url, {...init, redirect: 'error'}),
    });
    if (model) {
      this.defaultModel = model;
    }
  }

  async chat(messages: AIMessage[], options?: ChatOptions): Promise<AIResponse> {
    const model = options?.model || this.defaultModel;
    const response = await this.client.chat.completions.create({
      model,
      messages: messages.map(msg => ({
        role: msg.role,
        content: msg.content,
      })),
      ...requestLimits(model, options?.temperature, options?.maxTokens),
      stream: false,
    });

    const chatCompletion = response as OpenAI.Chat.Completions.ChatCompletion;
    const choice = chatCompletion.choices[0];
    if (!choice?.message?.content) {
      throw new Error('No response from OpenAI');
    }

    return {
      content: choice.message.content,
      usage: chatCompletion.usage ? {
        promptTokens: chatCompletion.usage.prompt_tokens,
        completionTokens: chatCompletion.usage.completion_tokens,
        totalTokens: chatCompletion.usage.total_tokens,
      } : undefined,
      model: chatCompletion.model,
    };
  }

  /**
   * Stream chat completion
   */
  async *stream(
    messages: AIMessage[],
    options?: ChatOptions
  ): AsyncGenerator<string, void, unknown> {
    const model = options?.model || this.defaultModel;
    const stream = await this.client.chat.completions.create({
      model,
      messages: messages.map(msg => ({
        role: msg.role,
        content: msg.content,
      })),
      ...requestLimits(model, options?.temperature, options?.maxTokens),
      stream: true,
    });

    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content;
      if (content) {
        yield content;
      }
    }
  }

  isAvailable(): boolean {
    return !!(this.apiKey || process.env.OPENAI_API_KEY);
  }

  getName(): string {
    return this.profile.providerName;
  }

  async testConnection(): Promise<boolean> {
    try {
      // Reasoning tokens count toward max_completion_tokens, so a 10-token probe can end before any text.
      const maxTokens = GPT_5_OR_6_MODEL.test(this.defaultModel) ? 1024 : 10;
      await this.chat([{ role: 'user', content: 'test' }], { maxTokens });
      return true;
    } catch {
      return false;
    }
  }

  getCapabilities(): ProviderCapabilities {
    return this.profile.capabilities;
  }

  /**
   * Generate embedding using OpenAI's API
   */
  async generateEmbedding(text: string, model?: string): Promise<number[]> {
    if (!this.profile.capabilities.supportsEmbeddings) {
      throw new Error(`${this.getName()} embedding support is model-dependent. Configure an explicit embedding provider.`);
    }

    const embeddingModel = model || this.defaultEmbeddingModel;

    const response = await this.client.embeddings.create({
      model: embeddingModel,
      input: text,
    });

    return response.data[0].embedding;
  }

  /**
   * Generate embeddings in batch (more efficient)
   */
  async generateBulkEmbeddings(texts: string[], model?: string): Promise<number[][]> {
    if (!this.profile.capabilities.supportsEmbeddings) {
      throw new Error(`${this.getName()} embedding support is model-dependent. Configure an explicit embedding provider.`);
    }

    const embeddingModel = model || this.defaultEmbeddingModel;

    const response = await this.client.embeddings.create({
      model: embeddingModel,
      input: texts,
    });

    return response.data.map(item => item.embedding);
  }

  /**
   * Count tokens accurately using tiktoken (if available)
   */
  countTokens(text: string): number {
    const result = tokenCounter.countTokens(text, this.defaultModel);
    return result.count;
  }

  /**
   * Estimate chat API cost
   */
  estimateChatCost(messages: AIMessage[], options?: ChatOptions): CostEstimate {
    const model = options?.model || this.defaultModel;
    const pricing = this.getModelPricing(model);

    const promptTokens = this.countMessagesTokens(messages);
    const completionTokens = options?.maxTokens || 1000; // Estimate

    const promptCost = (promptTokens / 1000000) * pricing.input;
    const completionCost = (completionTokens / 1000000) * pricing.output;

    return {
      promptCost,
      completionCost,
      totalCost: promptCost + completionCost,
      currency: 'USD',
    };
  }

  /**
   * Estimate embedding API cost
   */
  estimateEmbeddingCost(textCount: number, avgLength: number): CostEstimate {
    const pricing = this.getPricing();
    const tokensPerText = this.countTokens('a'.repeat(avgLength));
    const totalTokens = textCount * tokensPerText;

    const cost = (totalTokens / 1000000) * (pricing.embeddings?.input || 0);

    return {
      promptCost: cost,
      completionCost: 0,
      totalCost: cost,
      currency: 'USD',
    };
  }

  /**
   * Get pricing for current default models
   */
  getPricing() {
    if (this.registryPricing) {
      return {
        chat: chatPricing('openai', this.defaultModel),
        embeddings: { input: modelRegistry.getModelInfo(this.defaultEmbeddingModel)?.embeddingPricing ?? 0 },
      };
    }
    return this.profile.pricing || {
      chat: {
        input: 0,
        output: 0,
      },
    };
  }

  /**
   * Get pricing for specific model
   */
  private getModelPricing(model: string): { input: number; output: number } {
    return this.profile.modelPricing?.[model]
      || (this.registryPricing ? chatPricing('openai', model) : this.getPricing().chat);
  }
}
