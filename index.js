require('dotenv').config();

const express = require('express');
const session = require('express-session');
const { google } = require('googleapis');

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI,
  SESSION_SECRET,
  PORT: ENV_PORT,
  SCOPES = 'https://www.googleapis.com/auth/gmail.readonly',
} = process.env;

const PORT = Number(ENV_PORT || 8080);

['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI', 'SESSION_SECRET'].forEach((k) => {
  if (!process.env[k] || String(process.env[k]).trim() === '') {
    throw new Error(`Missing ${k} in environment (.env).`);
  }
});

if (!/^[0-9a-z-]+\.apps\.googleusercontent\.com$/i.test(GOOGLE_CLIENT_ID)) {
  throw new Error(
    `GOOGLE_CLIENT_ID doesn't look like a Web OAuth client ID (should end with .apps.googleusercontent.com). ` +
    `Value seen: "${GOOGLE_CLIENT_ID}"`
  );
}

try {
  const u = new URL(GOOGLE_REDIRECT_URI);
  if (!u.pathname || u.pathname === '/' || !u.protocol.startsWith('http')) {
    throw new Error('Redirect URI must include a path (e.g., /oauth2callback)');
  }
  if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && Number(u.port || (u.protocol === 'https:' ? 443 : 80)) !== PORT) {
    console.warn(
      `\n[WARN] PORT (${PORT}) does not match GOOGLE_REDIRECT_URI port (${u.port || (u.protocol === 'https:' ? 443 : 80)}). ` +
      `Your OAuth client in Google Cloud must whitelist the exact redirect URI you're using.\n`
    );
  }
} catch (e) {
  throw new Error(`GOOGLE_REDIRECT_URI is not a valid URL: "${GOOGLE_REDIRECT_URI}". ${e.message}`);
}

const app = express();

app.use(
  session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
  })
);

function getOAuth2Client() {
  return new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI
  );
}

app.get('/_diag', (req, res) => {
  const redactedSecret = GOOGLE_CLIENT_SECRET ? `${GOOGLE_CLIENT_SECRET.slice(0, 4)}...` : '(missing)';
  res.type('text/plain').send(
`Diagnostics
-----------
PORT:                  ${PORT}
GOOGLE_CLIENT_ID:      ${GOOGLE_CLIENT_ID}
GOOGLE_CLIENT_SECRET:  ${redactedSecret}
GOOGLE_REDIRECT_URI:   ${GOOGLE_REDIRECT_URI}
SCOPES:                ${SCOPES}
Signed in:             ${!!req.session.tokens}
`
  );
});

app.get('/', (req, res) => {
  const signedIn = !!req.session.tokens;
  res.send(`
    <h1>Gmail API Node App</h1>
    <p>${signedIn ? 'Signed in.' : 'Not signed in.'}</p>
    <ul>
      ${signedIn ? `
        <li><a href="/labels">List Gmail Labels</a></li>
        <li><a href="/logout">Logout</a></li>
      ` : `
        <li><a href="/auth">Sign in with Google</a></li>
      `}
      <li><a href="/_diag">Diagnostics</a></li>
    </ul>
  `);
});

app.get('/auth', (req, res) => {
  try {
    const oauth2Client = getOAuth2Client();
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: SCOPES.split(/\s+/),
    });
    res.redirect(url);
  } catch (e) {
    console.error('[AUTH URL ERROR]', e?.response?.data || e);
    res.status(500).send('Failed to create auth URL. Check your env and Google Cloud OAuth client configuration.');
  }
});

app.get('/oauth2callback', async (req, res) => {
  const { code, error, error_description } = req.query;

  if (error) {
    console.error('[OAUTH CALLBACK ERROR]', error, error_description || '');
    return res.status(400).send(`OAuth error: ${error}${error_description ? ' - ' + error_description : ''}`);
  }
  if (!code) {
    return res.status(400).send('Missing authorization code');
  }

  try {
    const oauth2Client = getOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    req.session.tokens = oauth2Client.credentials;
    res.redirect('/labels');
  } catch (e) {
    const details = e?.response?.data || e?.data || e?.message || e;
    console.error('[TOKEN EXCHANGE ERROR]', details);
    const hint = `
Hints:
- Ensure the OAuth client is type "Web application".
- The Authorized redirect URI in Google Cloud MUST match exactly: ${GOOGLE_REDIRECT_URI}
- Client ID & Secret must be from the same client in the same project.
- If you recently rotated/created a client, restart this server after updating .env.
`;
    res.status(500).send(`Failed to exchange auth code for tokens.\n\n${typeof details === 'string' ? details : JSON.stringify(details, null, 2)}\n${hint}`);
  }
});

app.get('/labels', async (req, res) => {
  if (!req.session.tokens) return res.redirect('/auth');

  const oauth2Client = getOAuth2Client();
  oauth2Client.setCredentials(req.session.tokens);

  try {
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const resp = await gmail.users.labels.list({ userId: 'me' });
    const labels = (resp.data.labels || []).map((l) => l.name);

    if (oauth2Client.credentials) {
      req.session.tokens = oauth2Client.credentials;
    }

    res.send(`
      <h1>Your Labels</h1>
      <pre>${labels.join('\n') || 'No labels found.'}</pre>
      <a href="/">Home</a>
    `);
  } catch (e) {
    console.error('[GMAIL API ERROR]', e?.response?.data || e);
    res.status(500).send('Failed to fetch labels.');
  }
});

app.get('/logout', async (req, res) => {
  try {
    if (req.session.tokens?.access_token) {
      const oauth2Client = getOAuth2Client();
      await oauth2Client.revokeToken(req.session.tokens.access_token);
    }
  } catch (e) {
    console.warn('[REVOKE WARNING]', e?.response?.data || e);
  } finally {
    req.session.destroy(() => res.redirect('/'));
  }
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  console.log(`Diagnostics: http://localhost:${PORT}/_diag`);
});
