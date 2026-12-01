import * as vscode from 'vscode';

export interface AiRuntimeConfig {
  enabled: boolean;
  providerType: 'openai-compatible' | 'ollama' | 'custom';
  endpointUrl: string;
  model: string;
  maxContextChars: number;
  maxOutputTokens: number;
  timeoutMs: number;
}

const API_KEY_SECRET_STORAGE_KEY = 'muleguard.ai.apiKey';

export function getAiConfig(scopeUri?: vscode.Uri): AiRuntimeConfig {
  const cfg = vscode.workspace.getConfiguration('muleguard', scopeUri);
  return {
    enabled: cfg.get<boolean>('ai.enabled', false),
    providerType: cfg.get<'openai-compatible' | 'ollama' | 'custom'>('ai.provider', 'openai-compatible'),
    endpointUrl: cfg.get<string>('ai.endpointUrl', 'https://api.openai.com/v1/chat/completions'),
    model: cfg.get<string>('ai.model', 'gpt-4o-mini'),
    maxContextChars: cfg.get<number>('ai.maxContextChars', 12000),
    maxOutputTokens: cfg.get<number>('ai.maxOutputTokens', 1200),
    timeoutMs: cfg.get<number>('ai.timeoutMs', 30000),
  };
}

export async function getStoredAiApiKey(secrets: vscode.SecretStorage): Promise<string | undefined> {
  return secrets.get(API_KEY_SECRET_STORAGE_KEY);
}

export async function storeAiApiKey(secrets: vscode.SecretStorage, apiKey: string): Promise<void> {
  await secrets.store(API_KEY_SECRET_STORAGE_KEY, apiKey.trim());
}

export async function clearStoredAiApiKey(secrets: vscode.SecretStorage): Promise<void> {
  await secrets.delete(API_KEY_SECRET_STORAGE_KEY);
}
