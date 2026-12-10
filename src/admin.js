const page = (title, body) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main>
    <h1>${title}</h1>${body}
  </main>
  <footer class="site-footer"><a href="/privacy">Privacy</a></footer>
</body>
</html>
`;

// The admin page, served only to the admin. The status, note, merge and
// history controls of later features go in this body.
export function renderAdminPage() {
  return page('Admin', `
    <p><a href="/">Back to Ideas</a></p>
    <p>Admin tools will appear here.</p>`);
}

// What anyone else gets: a plain message and no admin content.
export function renderAdminDenied(status) {
  const message = status === 401 ? 'Sign in as the admin to see this page.' : 'Only the admin can see this page.';
  return page('Not available', `
    <p>${message}</p>
    <p><a href="/">Back to Ideas</a></p>`);
}
