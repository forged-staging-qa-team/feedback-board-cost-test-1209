import { describe, it, expect } from 'vitest';
import { readAnthropicSettings } from '../src/anthropic-settings.js';

describe('readAnthropicSettings', () => {
  it.each([undefined, '', '   \t '])('is off silently for %j', (v) => {
    expect(readAnthropicSettings({ ANTHROPIC_API_KEY: v })).toEqual({ on: false, settings: null, warning: null });
  });
  it.each(['sk-ant a', 'sk-ant\r\nx', 'sk-\0ant', 'sk-ant-\u2014', 'sk-\x7fant', 'sk-ant-😀', '\rsk-ant-example', 'sk-ant-example\n', '\nsk-ant-example\r\n', 'sk-ant-\u0085example', '\u0085', 'sk-ant-example\t', 'sk-ant-\u009fx'])(
    'warns without the value for %j',
    (v) => {
      const r = readAnthropicSettings({ ANTHROPIC_API_KEY: v });
      expect(r.on).toBe(false);
      expect(r.settings).toBeNull();
      expect(r.warning).toContain('ANTHROPIC_API_KEY');
      expect(r.warning).not.toContain(v);
    },
  );
  it('is on with the trimmed key and builds a header', () => {
    const r = readAnthropicSettings({ ANTHROPIC_API_KEY: '  sk-ant-abc123  ' });
    expect(r).toEqual({ on: true, settings: { apiKey: 'sk-ant-abc123' }, warning: null });
    expect(() => new Headers({ 'x-api-key': r.settings.apiKey })).not.toThrow();
  });
});
