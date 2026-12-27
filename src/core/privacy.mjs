import { canonicalPathKey } from './paths.mjs';

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\uFEFF]/g;

const HIGH_RISK_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
];

function secretMaskIfLong(mask, minLen) {
  return (match, token) => {
    if (!token) return mask;
    return token.replace(/\s+/g, '').length >= minLen ? mask : match;
  };
}

const JWT_COMPACT_RE = /^eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{10,})?$/;

function redactMaybeWrappedJwt(match, token) {
  const compact = String(token || '').replace(/\s+/g, '');
  return JWT_COMPACT_RE.test(compact) ? '[REDACTED:JWT]' : match;
}

function redactBasicAuth(match, token) {
  if (!token) return match;
  // 纯全小写英文单词（如 "authentication"）不误杀；真实 Base64 凭据至少 8 字符且含大写/数字/+/=/或长度>=16
  if (/^[a-z]{1,15}$/.test(token)) return match;
  return 'Authorization: Basic [REDACTED:CRED]';
}

const INLINE_REDACT_PATTERNS = [
  { name: 'openai_key', re: /\bsk-([A-Za-z0-9_-]+(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9_-]+)*)/g, replacer: secretMaskIfLong('[REDACTED:KEY]', 20) },
  { name: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_([A-Za-z0-9]+(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9]+)*)/g, replacer: secretMaskIfLong('[REDACTED:TOKEN]', 20) },
  { name: 'github_pat', re: /\bgithub_pat_([A-Za-z0-9_]+(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9_]+)*)/g, replacer: secretMaskIfLong('[REDACTED:TOKEN]', 20) },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, mask: '[REDACTED:TOKEN]' },
  { name: 'aws_key', re: /\bAKIA[0-9A-Z]{16}\b/g, mask: '[REDACTED:KEY]' },
  { name: 'aws_secret', re: /\bAWS_SECRET_ACCESS_KEY[ \t]*=[ \t]*([A-Za-z0-9/+=]+(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9/+=]+)*)/gi, replacer: secretMaskIfLong('AWS_SECRET_ACCESS_KEY=[REDACTED:KEY]', 20) },
  { name: 'google_key', re: /\bAIza[0-9A-Za-z_-]{35,}\b/g, mask: '[REDACTED:KEY]' },
  { name: 'bearer_token', re: /\bBearer\s+([A-Za-z0-9._~+/=-]+(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9._~+/=-]+)*)/gi, replacer: secretMaskIfLong('Bearer [REDACTED:TOKEN]', 20) },
  { name: 'jwt', re: /\b(eyJ[A-Za-z0-9_.-]+(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9_.-]+)*)/g, replacer: redactMaybeWrappedJwt },
  { name: 'basic_auth', re: /\bAuthorization\s*:\s*Basic[ \t]+([A-Za-z0-9+/=]{8,})/gi, replacer: redactBasicAuth },
  { name: 'cookie_session', re: /\bCookie\s*:\s*[A-Za-z0-9_-]+\s*=\s*[A-Za-z0-9._~%+-]{6,}/gi, mask: 'Cookie: [REDACTED:COOKIE]' },
  { name: 'url_creds', re: /([a-z][a-z0-9+.-]*:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, mask: '$1[REDACTED:CRED]@' },
  { name: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, mask: '[REDACTED:EMAIL]' },
  { name: 'cn_phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, mask: '[REDACTED:PHONE]' },
];

const PRIVATE_IP_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b/g;

const PATH_START_RE =
  /(?:file:\/\/\/?[^\s"'`<>|;,)）\]}]+|(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?!\/)|(?<![\\\/A-Za-z0-9_])\\\\[^\s\\/"'`<>|]+[\\/]|(?<![A-Za-z0-9_:/\\])\/\/(?!(?:[Tt][Oo][Dd][Oo]|[Ff][Ii][Xx][Mm][Ee]|[Nn][Oo][Tt][Ee]|[Hh][Aa][Cc][Kk]|[Xx][Xx][Xx]|[Bb][Uu][Gg])(?=[\/:\s]|$))[^\s\/"'`<>|]+\/[^\s\/"'`<>|]|(?<![A-Za-z0-9_:/\\])%[A-Za-z_][A-Za-z0-9_]*%[\\/]|(?<![A-Za-z0-9_\\/])(?:\.\.[\\/])+|(?<![A-Za-z0-9_:/\\])~[\\/]|(?<![A-Za-z0-9_:/\\])\/(?:Users|home|root|mnt|opt|var|srv|etc|private|tmp|data|workspace)\/)/g;

const PATH_STOP_CHAR_RE = /[\r\n"'`<>|。：、【】]/;
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;
const ASCII_PROSE_STOP_WORDS = new Set([
  'and', 'or', 'to', 'from', 'with', 'in', 'on', 'at', 'for', 'by', 'of',
  'is', 'are', 'was', 'were', 'has', 'have', 'had', 'the', 'a', 'an', 'under',
  'done', 'ok', 'fixed', 'finished', 'completed', 'failed',
]);

function looksLikePathStart(str) {
  return /^(?:file:\/\/|(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?!\/)|\\\\[^\s\\/"'`<>|]+[\\/]|\/\/(?!(?:[Tt][Oo][Dd][Oo]|[Ff][Ii][Xx][Mm][Ee]|[Nn][Oo][Tt][Ee]|[Hh][Aa][Cc][Kk]|[Xx][Xx][Xx]|[Bb][Uu][Gg])(?=[\/:\s]|$))[^\s\/"'`<>|]+\/[^\s\/"'`<>|]|%[A-Za-z_][A-Za-z0-9_]*%[\\/]|(?:\.\.[\\/])+|~[\\/]|\/(?:Users|home|root|mnt|opt|var|srv|etc|private|tmp|data|workspace)\/)/.test(
    str
  );
}

export function stripLocalPaths(input) {
  if (typeof input !== 'string' || !input) return input;
  let out = '';
  let cursor = 0;
  PATH_START_RE.lastIndex = 0;

  while (true) {
    PATH_START_RE.lastIndex = cursor;
    const match = PATH_START_RE.exec(input);
    if (!match) {
      out += input.slice(cursor);
      break;
    }

    const start = match.index;
    out += input.slice(cursor, start);

    let i = start + match[0].length;
    let openParens = 0;
    let openFullParens = 0;
    let openBrackets = 0;

    while (i < input.length) {
      const ch = input[i];
      if (PATH_STOP_CHAR_RE.test(ch)) break;

      if (ch === '(') {
        openParens++;
        i++;
        continue;
      }
      if (ch === ')') {
        if (openParens > 0) {
          openParens--;
          i++;
          continue;
        }
        break;
      }
      if (ch === '（') {
        openFullParens++;
        i++;
        continue;
      }
      if (ch === '）') {
        if (openFullParens > 0) {
          openFullParens--;
          i++;
          continue;
        }
        break;
      }
      if (ch === '[') {
        openBrackets++;
        i++;
        continue;
      }
      if (ch === ']') {
        if (openBrackets > 0) {
          openBrackets--;
          i++;
          continue;
        }
        break;
      }

      if (ch === ',' || ch === ';' || ch === '，' || ch === '；') {
        // Keep punctuation only if path continues with a separator shortly after
        const rest = input.slice(i + 1, i + 40);
        if (/^[^\r\n"'`<>|。：、【】]*[\\/]/.test(rest)) {
          i++;
          continue;
        }
        break;
      }

      if (ch === ' ' || ch === '\t') {
        // Peek the next whitespace-delimited token (up to stop char)
        let j = i;
        while (j < input.length && (input[j] === ' ' || input[j] === '\t')) j++;
        let k = j;
        while (k < input.length && input[k] !== ' ' && input[k] !== '\t' && !PATH_STOP_CHAR_RE.test(input[k])) {
          k++;
        }
        const nextTok = input.slice(j, k);
        if (!nextTok || looksLikePathStart(nextTok)) break;

        const cleanNext = nextTok.replace(/[)）,;，；]+$/, '');
        const hasSepInNext = /[\\/]/.test(nextTok);
        const currentSlice = input.slice(start, i);
        const alreadyHasExt = FILE_EXT_RE.test(currentSlice);

        if (hasSepInNext) {
          i = j;
          continue;
        }
        if (!alreadyHasExt) {
          if (
            /^(?:\([^)]+\)|（[^）]+）)$/.test(cleanNext) ||
            FILE_EXT_RE.test(cleanNext) ||
            (/^[A-Za-z0-9._-]+$/.test(cleanNext) && !ASCII_PROSE_STOP_WORDS.has(cleanNext.toLowerCase()))
          ) {
            i = j;
            continue;
          }
        }
        break;
      }

      i++;
    }

    // Trim trailing unmatched sentence punctuation if not part of path
    while (i > start + match[0].length && /[,;，；:]/.test(input[i - 1])) {
      i--;
    }

    out += '[LOCAL_PATH]';
    cursor = i;
  }

  return out;
}

export function isPathExcluded(targetPath, excludePaths = []) {
  const key = canonicalPathKey(targetPath);
  if (!key) return false;
  for (const raw of excludePaths || []) {
    const ex = canonicalPathKey(raw);
    if (!ex) continue;
    if (key === ex) return true;
    const sep = process.platform === 'win32' ? '\\' : '/';
    if (key.startsWith(ex + sep) || key.startsWith(ex + '/')) {
      return true;
    }
  }
  return false;
}

export function stripUnsafeChars(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(ANSI_RE, '')
    .replace(CONTROL_RE, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

const INJECTION_BLOCK_TAG_RE = /<(\/?)(SYSTEM_MESSAGE|ADDITIONAL_METADATA)(?:[\s/][^<>]{0,256})?>/gi;

function stripTaggedBlocksLinear(text) {
  INJECTION_BLOCK_TAG_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let depth = 0;
  let match;
  while ((match = INJECTION_BLOCK_TAG_RE.exec(text)) !== null) {
    const isClose = match[1] === '/';
    if (!isClose) {
      if (depth === 0) {
        out += text.slice(cursor, match.index) + ' ';
      }
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0) {
        cursor = INJECTION_BLOCK_TAG_RE.lastIndex;
      }
    } else {
      // Stray closing tag outside block: drop the tag itself
      out += text.slice(cursor, match.index) + ' ';
      cursor = INJECTION_BLOCK_TAG_RE.lastIndex;
    }
  }
  if (depth === 0) {
    out += text.slice(cursor);
  }
  return out;
}

export function stripPromptInjection(text) {
  if (typeof text !== 'string') return '';
  return stripTaggedBlocksLinear(text)
    .replace(/<\/?[A-Z][A-Z0-9_]{2,}(?:[\s/][^<>]{0,256})?>/g, ' ');
}

export function containsHighRiskSecret(text) {
  if (typeof text !== 'string' || !text) return false;
  return HIGH_RISK_SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

export function compileCustomPatterns(patterns = []) {
  const compiled = [];
  for (const p of patterns || []) {
    if (!p) continue;
    if (p instanceof RegExp) {
      compiled.push(p);
    } else if (typeof p === 'string') {
      if (p.startsWith('/') && p.lastIndexOf('/') > 0) {
        const last = p.lastIndexOf('/');
        const body = p.slice(1, last);
        const flags = p.slice(last + 1) || 'gi';
        try {
          compiled.push(new RegExp(body, flags.includes('g') ? flags : flags + 'g'));
          continue;
        } catch {
          // Fall through to literal match
        }
      }
      const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      compiled.push(new RegExp(escaped, 'gi'));
    }
  }
  return compiled;
}

export function sanitizeText(rawText, options = {}) {
  const {
    maxLength = 240,
    redactPatterns = [],
    redactPrivateIps = false,
    stripPaths = false,
  } = options;

  let text = stripUnsafeChars(rawText);
  if (!text) return { text: '', dropped: false, redacted: false };

  text = stripPromptInjection(text);

  if (containsHighRiskSecret(text)) {
    return { text: '[DROPPED:PRIVATE_KEY_DETECTED]', dropped: true, redacted: true };
  }

  let redacted = false;
  for (const rule of INLINE_REDACT_PATTERNS) {
    rule.re.lastIndex = 0;
    const next = rule.replacer ? text.replace(rule.re, rule.replacer) : text.replace(rule.re, rule.mask);
    if (next !== text) {
      redacted = true;
      text = next;
    }
  }

  if (redactPrivateIps) {
    PRIVATE_IP_RE.lastIndex = 0;
    const next = text.replace(PRIVATE_IP_RE, '[REDACTED:IP]');
    if (next !== text) {
      redacted = true;
      text = next;
    }
  }

  for (const re of compileCustomPatterns(redactPatterns)) {
    re.lastIndex = 0;
    const next = text.replace(re, '[REDACTED]');
    if (next !== text) {
      redacted = true;
      text = next;
    }
  }

  if (stripPaths) {
    const next = stripLocalPaths(text);
    if (next !== text) {
      redacted = true;
      text = next;
    }
  }

  // Collapse multi-line noise into single clean line for labels/summaries
  text = text.replace(/\s+/g, ' ').trim();
  if (maxLength > 0 && text.length > maxLength) {
    text = text.slice(0, maxLength - 1).trimEnd() + '…';
  }

  return { text, dropped: false, redacted };
}

export function sanitizeTitle(rawText, options = {}) {
  if (typeof rawText !== 'string') return '';
  // Remove common injected XML-like prompt blocks (e.g. <USER_REQUEST>, <SYSTEM_MESSAGE>)
  const cleaned = stripPromptInjection(rawText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('────') && !l.startsWith('[Orca:')) || '';

  const res = sanitizeText(cleaned, { maxLength: options.maxLength ?? 140, ...options });
  return res.text;
}
