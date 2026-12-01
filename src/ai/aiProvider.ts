import * as vscode from 'vscode';
import { AiRuntimeConfig } from './aiConfig';

export interface AiCompletionRequest {
  systemPrompt: string;
  userPrompt: string;
  config: AiRuntimeConfig;
  apiKey?: string;
  cancellationToken?: vscode.CancellationToken;
}

export interface AiCompletionResponse {
  text: string;
  model: string;
}

export type AiTransportFn = (req: AiCompletionRequest) => Promise<AiCompletionResponse>;

/**
 * Default HTTP fetch adapter supporting OpenAI-compatible chat completions and Ollama APIs.
 * Explicit opt-in only; respects AbortController cancellation and timeout budgets.
 */
export const defaultHttpAiTransport: AiTransportFn = async (
  req: AiCompletionRequest
): Promise<AiCompletionResponse> => {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), req.config.timeoutMs);

  let cancelSub: vscode.Disposable | undefined;
  if (req.cancellationToken) {
    cancelSub = req.cancellationToken.onCancellationRequested(() => {
      controller.abort();
    });
  }

  try {
    const isOllama = req.config.providerType === 'ollama';
    const body = isOllama
      ? {
          model: req.config.model,
          stream: false,
          messages: [
            { role: 'system', content: req.systemPrompt },
            { role: 'user', content: req.userPrompt },
          ],
          options: { num_predict: req.config.maxOutputTokens },
        }
      : {
          model: req.config.model,
          max_tokens: req.config.maxOutputTokens,
          temperature: 0.1,
          messages: [
            { role: 'system', content: req.systemPrompt },
            { role: 'user', content: req.userPrompt },
          ],
        };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (req.apiKey) {
      headers['Authorization'] = `Bearer ${req.apiKey}`;
    }

    const response = await fetch(req.config.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`AI provider returned HTTP ${response.status}: ${errBody.slice(0, 200)}`);
    }

    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      message?: { content?: string };
      model?: string;
    };

    const text =
      json.choices?.[0]?.message?.content ?? json.message?.content ?? '';
    if (!text.trim()) {
      throw new Error('AI provider returned an empty completion.');
    }

    return { text, model: json.model ?? req.config.model };
  } finally {
    clearTimeout(timeoutHandle);
    cancelSub?.dispose();
  }
};
