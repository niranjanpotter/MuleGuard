import * as crypto from 'crypto';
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

const LEGACY_API_KEY_SECRET_STORAGE_KEY = 'muleguard.ai.apiKey';

export function buildEndpointCredentialKey(config: Pick<AiRuntimeConfig, 'providerType' | 'endpointUrl'>): string {
  let origin = config.endpointUrl.trim().toLowerCase();
  try {
    const parsed = new URL(config.endpointUrl);
    origin = `${parsed.protocol}//${parsed.host}`;
  } catch {
    // keep raw trimmed string
  }
  const digest = crypto.createHash('sha256').update(`${config.providerType}|${origin}`).digest('hex').slice(0, 16);
  return `${LEGACY_API_KEY_SECRET_STORAGE_KEY}.${digest}`;
}

export function validateAiEndpointUrl(endpointUrl: string, providerType: AiRuntimeConfig['providerType']): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    return `Invalid AI endpoint URL: "${endpointUrl}".`;
  }
  if (parsed.protocol === 'https:') {
    return undefined;
  }
  const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  if (parsed.protocol === 'http:' && (providerType === 'ollama' || isLocalHost)) {
    return undefined;
  }
  return `Insecure AI endpoint protocol "${parsed.protocol}" rejected for non-local host "${parsed.hostname}". Use HTTPS or localhost.`;
}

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

export async function getStoredAiApiKey(
  secrets: vscode.SecretStorage,
  config?: Pick<AiRuntimeConfig, 'providerType' | 'endpointUrl'>
): Promise<string | undefined> {
  if (config) {
    const scoped = await secrets.get(buildEndpointCredentialKey(config));
    if (scoped) return scoped;
  }
  return secrets.get(LEGACY_API_KEY_SECRET_STORAGE_KEY);
}

export async function storeAiApiKey(
  secrets: vscode.SecretStorage,
  apiKey: string,
  config?: Pick<AiRuntimeConfig, 'providerType' | 'endpointUrl'>
): Promise<void> {
  const keyName = config ? buildEndpointCredentialKey(config) : LEGACY_API_KEY_SECRET_STORAGE_KEY;
  await secrets.store(keyName, apiKey.trim());
}

export async function clearStoredAiApiKey(
  secrets: vscode.SecretStorage,
  config?: Pick<AiRuntimeConfig, 'providerType' | 'endpointUrl'>
): Promise<void> {
  if (config) {
    await secrets.delete(buildEndpointCredentialKey(config));
  }
  await secrets.delete(LEGACY_API_KEY_SECRET_STORAGE_KEY);
}
