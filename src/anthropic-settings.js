// What Node accepts in an HTTP header value (see email-settings.js).
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

// Returns { on: true, settings: { apiKey }, warning: null }
// or { on: false, settings: null, warning } (warning is null when unset).
export function readAnthropicSettings(env = process.env) {
  const raw = env.ANTHROPIC_API_KEY ?? '';
  const apiKey = raw.trim();
  if (!apiKey) return { on: false, settings: null, warning: null };
  // Control characters are checked on the untrimmed value so that a leading or
  // trailing CR/LF/tab is refused rather than silently trimmed away.
  if (/[\x00-\x1f\x7f-\x9f]/.test(raw) || /\s/.test(apiKey) || !HEADER_VALUE.test(apiKey)) {
    return { on: false, settings: null, warning: 'AI summaries are off (invalid: ANTHROPIC_API_KEY).' };
  }
  return { on: true, settings: { apiKey }, warning: null };
}
