import { describe, expect, it } from 'vitest';
import { renderClerkLoginPage } from '../src/admin.js';

const render = (o = {}) => renderClerkLoginPage({ publishableKey: 'pk_test_abc', frontendApi: 'x.clerk.accounts.dev', ...o });

describe('renderClerkLoginPage', () => {
  it('has title, heading, mount, regions, link and footer', () => {
    const h = render();
    expect(h).toContain('<title>Admin sign-in</title>');
    expect(h).toContain('<h1>Admin sign-in</h1>');
    expect(h).toContain('id="clerk-sign-in"');
    expect(h).toMatch(/id="clerk-status"[^>]*role="status"/);
    expect(h).toMatch(/id="clerk-error"[^>]*role="alert" hidden/);
    expect(h).toMatch(/<a class="back-link" href="\/">Back to Ideas<\/a>/);
    expect(h).toContain('href="/styles.css"');
    expect(h).toContain('href="/privacy"');
  });
  it('loads Clerk and the local script', () => {
    const h = render();
    expect(h).toMatch(/<script async crossorigin="anonymous" data-clerk-publishable-key="pk_test_abc" src="https:\/\/x\.clerk\.accounts\.dev\/npm\/@clerk\/clerk-js@5\/dist\/clerk\.browser\.js">/);
    expect(h).toContain('<script type="module" src="/admin-login.js">');
  });
  it('escapes both values', () => {
    const h = render({ publishableKey: 'a"><b>', frontendApi: 'h"><i>' });
    expect(h).not.toContain('<b>');
    expect(h).not.toContain('<i>');
    expect(h).toContain('a&quot;&gt;&lt;b&gt;');
    expect(h).toContain('h&quot;&gt;&lt;i&gt;');
  });
});
