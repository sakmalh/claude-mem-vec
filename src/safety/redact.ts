/**
 * S4: observations are built from tool input and output, which routinely contain
 * credentials. Redaction runs before anything is stored AND before the text is
 * sent to the compression model — both are disclosure points.
 */

interface Rule {
  readonly name: string;
  readonly pattern: RegExp;
}

// Ordered longest/most-specific first so a broad rule cannot shadow a narrow one.
const RULES: readonly Rule[] = [
  { name: 'pem', pattern: /-----BEGIN[ A-Z]*PRIVATE KEY-----[\s\S]*?-----END[ A-Z]*PRIVATE KEY-----/g },
  { name: 'anthropic', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'github', pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}/g },
  { name: 'slack', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'google', pattern: /\bAIza[A-Za-z0-9_-]{35}/g },
  { name: 'aws-key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { name: 'db-url', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]+@[^\s/]+/gi },
  { name: 'bearer', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  { name: 'env-assign', pattern: /\b([A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_?KEY|PRIVATE_?KEY)[A-Z0-9_]*)\s*[=:]\s*["']?([^\s"']{6,})["']?/gi },
];

/** Filenames whose contents are secrets by definition — never captured at all. */
const SECRET_FILES = [
  /(^|\/)\.env(\.[\w.-]+)?$/i,
  /(^|\/)[\w.-]*credentials?[\w.-]*$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /(^|\/)\.(npmrc|pypirc|netrc|pgpass)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i,
];

export function isSecretFile(path: string): boolean {
  const p = path.split('\\').join('/');
  return SECRET_FILES.some((re) => re.test(p));
}

export interface RedactionResult {
  readonly text: string;
  readonly redacted: readonly string[];
}

export function redact(input: string): RedactionResult {
  const hits: string[] = [];
  let text = input;
  for (const { name, pattern } of RULES) {
    text = text.replace(pattern, (_match, ...groups) => {
      hits.push(name);
      // Keep the variable name visible for env assignments; only the value is
      // secret, and the name is often what makes the observation useful.
      if (name === 'env-assign' && typeof groups[0] === 'string') {
        return `${groups[0]}=[REDACTED]`;
      }
      return `[REDACTED:${name}]`;
    });
  }
  return { text, redacted: [...new Set(hits)] };
}
