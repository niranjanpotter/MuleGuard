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
      const safeBody = req.apiKey ? errBody.split(req.apiKey).join('[REDACTED]') : errBody;
      if (response.status === 401 || response.status === 403) {
        throw new Error(`Authentication failed (HTTP ${response.status}) for ${req.config.endpointUrl}. Verify your API key in VS Code SecretStorage.`);
      }
      if (response.status === 404 || /model.*not.*found|does not exist/i.test(safeBody)) {
        throw new Error(`Model or endpoint not found (HTTP ${response.status}) for model "${req.config.model}" at ${req.config.endpointUrl}.`);
      }
      throw new Error(`AI provider returned HTTP ${response.status}: ${safeBody.slice(0, 200)}`);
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
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = req.apiKey ? rawMsg.split(req.apiKey).join('[REDACTED]') : rawMsg;
    if ((err instanceof Error && err.name === 'AbortError') || /aborted|timeout/i.test(safeMsg)) {
      throw new Error(`AI request timed out or was cancelled after ${req.config.timeoutMs}ms (${req.config.endpointUrl}).`);
    }
    if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|fetch failed/i.test(safeMsg)) {
      const ollamaHint = req.config.providerType === 'ollama' ? ' Ensure local Ollama is running.' : '';
      throw new Error(`Could not connect to AI endpoint ${req.config.endpointUrl}.${ollamaHint} (${safeMsg})`);
    }
    throw new Error(safeMsg);
  } finally {
    clearTimeout(timeoutHandle);
    cancelSub?.dispose();
  }
};
