const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

// Returns { on: true, settings: { token, from, baseUrl }, warning: null }
// or { on: false, settings: null, warning } (warning is null when nothing is set).
export function readEmailSettings(env = process.env) {
  const token = env.POSTMARK_SERVER_TOKEN?.trim() || '';
  const from = env.POSTMARK_FROM_EMAIL?.trim() || '';
  const rawBase = env.PUBLIC_BASE_URL?.trim() || '';
  if (!token && !from && !rawBase) return { on: false, settings: null, warning: null };

  const missing = [];
  const invalid = [];
  if (!token) missing.push('POSTMARK_SERVER_TOKEN');
  // Node refuses these in an HTTP header value, so every send would fail.
  else if (/[\r\n\0]/.test(token)) invalid.push('POSTMARK_SERVER_TOKEN');
  if (!from) missing.push('POSTMARK_FROM_EMAIL');
  else if (!EMAIL.test(from)) invalid.push('POSTMARK_FROM_EMAIL');
  let baseUrl = '';
  if (!rawBase) missing.push('PUBLIC_BASE_URL');
  else {
    try {
      const url = new URL(rawBase);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
      // A query or fragment (even an empty "?" or "#") would swallow the
      // appended "/admin#idea-N", so the link would not open Admin.
      if (/[?#]/.test(rawBase)) throw new Error('query or fragment');
      // Rebuild from the parsed parts so the link base is exactly
      // origin + path with no trailing slash: `${baseUrl}/admin#idea-N`.
      baseUrl = url.origin + url.pathname.replace(/\/+$/, '');
    } catch {
      invalid.push('PUBLIC_BASE_URL');
    }
  }
  if (missing.length || invalid.length) {
    const parts = [];
    if (missing.length) parts.push(`missing: ${missing.join(', ')}`);
    if (invalid.length) parts.push(`invalid: ${invalid.join(', ')}`);
    return { on: false, settings: null, warning: `New-idea emails are off (${parts.join('; ')}).` };
  }
  return { on: true, settings: { token, from, baseUrl }, warning: null };
}
