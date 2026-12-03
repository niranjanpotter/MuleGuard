export type EvidenceStatus = 'VERIFIED' | 'INFERRED' | 'UNKNOWN' | 'ADVISORY';

export type SymbolResolutionState =
  | 'local'
  | 'dependency'
  | 'declared-external'
  | 'unknown'
  | 'missing'
  | 'ambiguous';

export interface SymbolLocation {
  file: string;
  line: number;
  container?: string;
}

export interface SymbolProvenance {
  state: SymbolResolutionState;
  kind: 'flow' | 'sub-flow' | 'error-handler';
  name: string;
  artifact?: string;
  version?: string;
  resource?: string;
  location?: SymbolLocation;
  candidates?: SymbolLocation[];
  reason?: string;
}

export interface UnifiedFinding {
  ruleId: string;
  ruleVersion: string;
  applicationId: string;
  file: string;
  line: number;
  endLine?: number;
  column?: number;
  endColumn?: number;
  severity: 'error' | 'warning' | 'info';
  evidenceStatus: EvidenceStatus;
  message: string;
  relatedLocations?: SymbolLocation[];
  suggestedAction?: string;
  fingerprint: string;
}

export type ChecklistVerdict =
  | 'PASSED'
  | 'FAILED'
  | 'MANUAL_REVIEW'
  | 'NOT_EVALUATED'
  | 'NOT_APPLICABLE';

export interface ScoreCalculationInput {
  passedCount: number;
  failedCount: number;
  highFailedCount?: number;
  mediumFailedCount?: number;
  lowFailedCount?: number;
  notEvaluatedCount?: number;
  notApplicableCount?: number;
  manualCount?: number;
}

export interface MuleGuardScoreSummary {
  score: number | null;
  grade: string;
  insufficientEvidence: boolean;
  evaluatedCount: number;
  totalAutomated: number;
  coveragePercent: number;
  passRatePercent: number | null;
}

/**
 * Shared deterministic scoring policy across checklist, dashboard, badge, and Maven parity helpers.
 * Never counts NOT_EVALUATED, NOT_APPLICABLE, or MANUAL_REVIEW rows as automated passes.
 */
export function computeMuleGuardScore(input: ScoreCalculationInput): MuleGuardScoreSummary {
  const evaluatedCount = Math.max(0, input.passedCount + input.failedCount);
  const notEvaluated = Math.max(0, input.notEvaluatedCount ?? 0);
  const totalAutomated = evaluatedCount + notEvaluated;
  const coveragePercent = totalAutomated > 0 ? Math.round((evaluatedCount / totalAutomated) * 100) : 0;

  if (evaluatedCount === 0) {
    return {
      score: null,
      grade: 'N/A',
      insufficientEvidence: true,
      evaluatedCount: 0,
      totalAutomated,
      coveragePercent,
      passRatePercent: null,
    };
  }

  const passRatePercent = Math.round((input.passedCount / evaluatedCount) * 100);
  const score = passRatePercent;
  const grade =
    score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';

  return {
    score,
    grade,
    insufficientEvidence: false,
    evaluatedCount,
    totalAutomated,
    coveragePercent,
    passRatePercent,
  };
}

/**
 * Escapes project-controlled text before interpolating into HTML webviews or exports.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Redacts potential secrets, private keys, JWTs, AWS keys, and Bearer tokens before reporting or logging.
 */
export function redactSecretText(input: string): string {
  let out = input;
  // Private key blocks
  out = out.replace(
    /-----BEGIN (?:[A-Z ]*?)PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z ]*?)PRIVATE KEY-----|$)/g,
    '[REDACTED_PRIVATE_KEY]'
  );
  // AWS access keys
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, (m) => `${m.slice(0, 4)}***[REDACTED]`);
  // JWT tokens
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_.-]*)?\b/g,
    'eyJ***[REDACTED_JWT]'
  );
  // Quoted or unquoted credential keys with quoted values (XML, JSON, DataWeave, YAML)
  // Handles escaped quotes inside values and preserves Mule placeholders (${...}, #[...]) and encrypted YAML (![...]).
  const secretKeyPattern =
    '(?:password|passwd|pwd|clientSecret|client_secret|client-secret|clientId|client_id|client-id|apiKey|api_key|api-key|accessToken|access_token|access-token|refreshToken|refresh_token|bearer|authorization|secret|privateKey|private_key)';

  out = out.replace(
    new RegExp(
      `(["']?)(${secretKeyPattern})\\1(\\s*[=:]\\s*)(["'])((?:\\\\.|(?!\\4)[^\\r\\n])*)\\4`,
      'gi'
    ),
    (full, keyQuote, key, sep, valQuote, val) => {
      const trimmedVal = String(val).trim();
      if (
        !trimmedVal ||
        trimmedVal.startsWith('${') ||
        trimmedVal.startsWith('#[') ||
        trimmedVal.startsWith('![') ||
        trimmedVal.includes('[REDACTED')
      ) {
        return full;
      }
      return `${keyQuote}${key}${keyQuote}${sep}${valQuote}[REDACTED]${valQuote}`;
    }
  );

  // Unquoted credential values in YAML (`password: secret`) and .properties (`password=secret`)
  out = out.replace(
    new RegExp(
      `(["']?)(${secretKeyPattern})\\1(\\s*[=:]\\s*)(?!["']|\\$\\{|#\\[|!\\[|\\[REDACTED)([^\\s,}\\]"';#]+)`,
      'gi'
    ),
    (full, keyQuote, key, sep, val) => {
      if (!val || val === 'null' || val === 'true' || val === 'false') {
        return full;
      }
      return `${keyQuote}${key}${keyQuote}${sep}[REDACTED]`;
    }
  );

  // Bearer <token> literals outside placeholders
  out = out.replace(
    /\bBearer\s+(?!\$\{)(?!#\[)(?!\[REDACTED)[A-Za-z0-9._~+/=-]{6,}/gi,
    'Bearer [REDACTED]'
  );
  return out;
}
