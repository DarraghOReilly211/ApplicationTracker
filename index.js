require('dotenv').config();

const express = require('express');
const session = require('express-session');
const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI,
  SESSION_SECRET,
  PORT: ENV_PORT,
  SCOPES = 'https://www.googleapis.com/auth/gmail.modify', // needed for trashing threads
  WALLPAPER, // optional: URL or local file path to a wallpaper image
} = process.env;

const PORT = Number(ENV_PORT || 8080);

// --- Validate environment (fail fast on criticals) ---
['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI', 'SESSION_SECRET'].forEach((environmentKey) => {
  if (!process.env[environmentKey] || String(process.env[environmentKey]).trim() === '') {
    throw new Error(`Missing ${environmentKey} in environment (.env).`);
  }
});

// --- Basic sanity checks on Google config ---
if (!/^[0-9a-z-]+\.apps\.googleusercontent\.com$/i.test(GOOGLE_CLIENT_ID)) {
  throw new Error(
    `GOOGLE_CLIENT_ID doesn't look like a Web OAuth client ID (should end with .apps.googleusercontent.com). ` +
    `Value seen: "${GOOGLE_CLIENT_ID}"`
  );
}

try {
  const redirect = new URL(GOOGLE_REDIRECT_URI);

  // Require http(s) and a concrete path like /oauth2callback
  if (!redirect.pathname || redirect.pathname === '/' || !redirect.protocol.startsWith('http')) {
    throw new Error('Redirect URI must include a path (e.g., /oauth2callback)');
  }

  // For localhost, ensure the OAuth redirect URI port matches the actual server port
  const redirectPort = Number(redirect.port || (redirect.protocol === 'https:' ? 443 : 80));
  if ((redirect.hostname === 'localhost' || redirect.hostname === '127.0.0.1') && redirectPort !== PORT) {
    console.warn(
      `\n[WARN] PORT (${PORT}) does not match GOOGLE_REDIRECT_URI port (${redirectPort}). ` +
      `Your OAuth client in Google Cloud must whitelist the exact redirect URI you're using.\n`
    );
  }
} catch (e) {
  throw new Error(`GOOGLE_REDIRECT_URI is not a valid URL: "${GOOGLE_REDIRECT_URI}". ${e.message}`);
}

const app = express();

// --- Sessions hold per-user Google tokens between requests ---
app.use(
  session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
  })
);

// --- Parse JSON bodies for small POST APIs (e.g., delete by subject) ---
app.use(express.json());

// --- Always serve fresh HTML (avoid stale dashboards) ---
app.use((_, response, next) => {
  response.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  response.set('Pragma', 'no-cache');
  response.set('Expires', '0');
  next();
});

// ---------- Wallpaper support ----------
// If WALLPAPER is a URL, we use it directly in CSS.
// If WALLPAPER is a local path and exists, we serve it at /wallpaper for safe access.
let wallpaperPublicUrl = null;

if (WALLPAPER && /^https?:\/\//i.test(WALLPAPER)) {
  wallpaperPublicUrl = WALLPAPER;
} else if (WALLPAPER && typeof WALLPAPER === 'string') {
  const absolute = path.resolve(WALLPAPER);
  if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
    app.get('/wallpaper', (req, res) => {
      res.sendFile(absolute);
    });
    wallpaperPublicUrl = '/wallpaper';
  } else {
    console.warn(`[WARN] WALLPAPER path not found or not a file: ${absolute}`);
  }
}

// Helper: returns the CSS background layers, injecting wallpaper if configured
function pageBackgroundCSS() {
  const wallpaperLayer = wallpaperPublicUrl
    ? `url('${wallpaperPublicUrl}') center / cover no-repeat fixed, `
    : '';
  // Gradients + wallpaper + solid base color
  return `
    ${wallpaperLayer}
    radial-gradient(1200px 600px at 20% -10%, rgba(124,58,237,0.25), transparent),
    radial-gradient(1000px 800px at 110% 110%, rgba(249,115,22,0.2), transparent),
    var(--bg)
  `;
}

// --- Helper: construct OAuth2 client ---
function getOAuth2Client() {
  return new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI
  );
}

// --- Home: if signed in, go to Applications grid; else show sign-in CTA ---
app.get('/', (request, response) => {
  if (request.session.tokens) return response.redirect('/applications');
  response.send(`
    <div style="min-height:100vh;background:${pageBackgroundCSS()};display:flex;align-items:center;justify-content:center;padding:24px;">
      <div style="width:100%;max-width:760px;background:rgba(0,0,0,0.35);backdrop-filter:blur(8px);border:1px solid rgba(255,255,255,0.25);border-radius:16px;padding:28px;color:#fff;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Ubuntu,Cantarell,Noto Sans,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,0.25);">
        <h1 style="margin:0 0 8px 0;font-size:28px;letter-spacing:0.2px;">Gmail Applications Tracker</h1>
        <p style="margin:0 0 18px 0;opacity:0.9;">A simple dashboard that flags your job applications as <strong>Open</strong> or <strong>Closed</strong>.</p>
        <a href="/auth" style="display:inline-block;padding:12px 16px;border-radius:12px;background:#f97316;color:#111827;font-weight:700;text-decoration:none;box-shadow:0 6px 20px rgba(249,115,22,0.35);">Sign in with Google</a>
      </div>
    </div>
  `);
});

// --- OAuth: start ---
app.get('/auth', (request, response) => {
  try {
    const oauth2Client = getOAuth2Client();
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: SCOPES.split(/\s+/),
    });
    response.redirect(url);
  } catch (e) {
    console.error('[AUTH URL ERROR]', e?.response?.data || e);
    response.status(500).send('Failed to create auth URL. Check your env and Google Cloud OAuth client configuration.');
  }
});

// --- OAuth: callback, exchange code for tokens, save in session, go to grid ---
app.get('/oauth2callback', async (request, response) => {
  const { code, error, error_description } = request.query;

  if (error) {
    console.error('[OAUTH CALLBACK ERROR]', error, error_description || '');
    return response.status(400).send(`OAuth error: ${error}${error_description ? ' - ' + error_description : ''}`);
  }
  if (!code) {
    return response.status(400).send('Missing authorization code');
  }

  try {
    const oauth2Client = getOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    request.session.tokens = oauth2Client.credentials;
    response.redirect('/applications');
  } catch (e) {
    const details = e?.response?.data || e?.data || e?.message || e;
    console.error('[TOKEN EXCHANGE ERROR]', details);
    response.status(500).send('Failed to exchange auth code for tokens.');
  }
});

// ---------- Gmail parsing helpers ----------

// Normalize reply/forward prefixes away for clean grouping
function normalizeSubject(subject) {
  if (!subject) return '(no subject)';
  return subject.replace(/^\s*(re|fwd?):\s*/gi, '').trim();
}

// Grab a specific header value by case-insensitive name
function header(headersArray, headerName) {
  const headerMatch = (headersArray || []).find(
    (headerObject) => headerObject.name?.toLowerCase() === headerName.toLowerCase()
  );
  return headerMatch ? headerMatch.value || '' : '';
}

// Decode body text for a single part, recursing if multipart
function partText(part) {
  if (!part) return '';
  if (part.body && part.body.data) {
    const buffer = Buffer.from(part.body.data, 'base64'); // Gmail uses base64url; base64 is fine for text bodies
    return buffer.toString('utf8');
  }
  if (part.parts && Array.isArray(part.parts)) {
    return part.parts.map(partText).join('\n');
  }
  return '';
}

// Remove HTML tags/scripts/styles and decode a few common entities
function htmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// Best-effort to get readable text out of any Gmail payload
function extractMessageText(payload) {
  if (!payload) return '';
  const mimeType = payload.mimeType || '';
  if (mimeType.includes('text/plain')) return partText(payload);
  if (mimeType.includes('text/html')) return htmlToText(partText(payload));

  if (payload.parts && Array.isArray(payload.parts)) {
    const plainTexts = payload.parts
      .filter((p) => (p.mimeType || '').includes('text/plain'))
      .map(partText)
      .join('\n');

    const htmlTexts = payload.parts
      .filter((p) => (p.mimeType || '').includes('text/html'))
      .map((p) => htmlToText(partText(p)))
      .join('\n');

    return plainTexts || htmlTexts || payload.parts.map(extractMessageText).join('\n');
  }
  return partText(payload);
}

// Simple HTML escaping for output safety
function escapeHtml(input) {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Phrase lists to detect application vs rejection signals
const POSITIVE_TERMS = [
  'apply', 'applying', 'applied', 'application', 'applications',
  'application received', 'thank you for applying', 'thanks for your application',
  'we received your application', 'has been received', 'has been submitted',
  'we have received', 'we’ve received', 'submission received', 'your application was successfully submitted',
  'candidate profile', 'considering your application', 'we are reviewing', 'under consideration',
  'your application is now in our system', 'job application confirmation', 'successfully applied', 'applied for the position'
];

const NEGATIVE_TERMS = [
  'unfortunately', 'regret', 'unsuccessful', 'not selected', 'not moving forward',
  'moving forward with other candidates', 'pursue other candidates', 'other candidates',
  'more suitable candidates', 'declined', 'reject', 'rejected', 'no longer under consideration',
  'won’t be proceeding', "won't be proceeding", 'will not be proceeding'
];

function containsAny(text, terms) {
  const loweredText = String(text || '').toLowerCase();
  return terms.some((term) => loweredText.includes(term.toLowerCase()));
}

// Query Gmail, group by normalized subject, and calculate status
async function fetchApplications(gmailClient, oauth2Client) {
  const gmailQuery = '(apply OR applying OR applied OR application OR applications)';
  const threadIdSet = new Set();
  let nextPageToken = undefined;
  let safetyIterations = 0;

  // 1) List messages by query and collect unique thread IDs
  do {
    const listResponse = await gmailClient.users.messages.list({
      userId: 'me',
      q: gmailQuery,
      pageToken: nextPageToken,
      maxResults: 100,
    });
    (listResponse.data.messages || []).forEach((message) => {
      if (message.threadId) threadIdSet.add(message.threadId);
    });
    nextPageToken = listResponse.data.nextPageToken;
    safetyIterations += 1;
  } while (nextPageToken && safetyIterations < 10);

  // 2) For each thread, derive subject/from/latest/status
  const results = [];
  for (const threadId of threadIdSet) {
    const threadResponse = await gmailClient.users.threads.get({
      userId: 'me',
      id: threadId,
      format: 'full',
    });

    const messages = threadResponse.data.messages || [];
    let latestTimestamp = 0;
    let pickedSubject = '';
    let pickedFrom = '';
    let hasPositiveSignal = false;
    let hasNegativeSignal = false;

    for (const message of messages) {
      const headersArray = message.payload?.headers || [];
      const subjectHeader = header(headersArray, 'Subject');
      const fromHeader = header(headersArray, 'From');

      const internalDateNumber = Number(message.internalDate || 0);
      if (internalDateNumber > latestTimestamp) {
        latestTimestamp = internalDateNumber;
        pickedSubject = subjectHeader || pickedSubject;
        pickedFrom = fromHeader || pickedFrom;
      }

      const messageBodyText = extractMessageText(message.payload) + ' ' + subjectHeader;
      if (containsAny(messageBodyText, POSITIVE_TERMS)) hasPositiveSignal = true;
      if (containsAny(messageBodyText, NEGATIVE_TERMS)) hasNegativeSignal = true;
    }

    if (!hasPositiveSignal) continue;

    const normalizedSubject = normalizeSubject(pickedSubject);
    results.push({
      subject: normalizedSubject || '(no subject)',
      from: pickedFrom || '',
      latestIso: latestTimestamp ? new Date(latestTimestamp).toISOString() : '',
      status: hasNegativeSignal ? 'Closed' : 'Open',
      threadId,
      count: messages.length,
    });
  }

  // 3) De-duplicate by normalized subject; merge latest and closed status
  const deduplicated = new Map();
  for (const result of results) {
    const key = result.subject.toLowerCase();
    const seen = deduplicated.get(key);
    if (!seen) {
      deduplicated.set(key, result);
    } else {
      const closed = seen.status === 'Closed' || result.status === 'Closed';
      const latest =
        new Date(result.latestIso).getTime() > new Date(seen.latestIso).getTime()
          ? result.latestIso
          : seen.latestIso;
      deduplicated.set(key, { ...seen, status: closed ? 'Closed' : 'Open', latestIso: latest });
    }
  }

  // 4) Sort newest first for the grid
  const rows = Array.from(deduplicated.values()).sort(
    (a, b) => new Date(b.latestIso) - new Date(a.latestIso)
  );

  return rows;
}

// ---------- Applications Grid (styled, with Delete + Details) ----------
app.get('/applications', async (request, response) => {
  if (!request.session.tokens) return response.redirect('/auth');

  const oauth2Client = getOAuth2Client();
  oauth2Client.setCredentials(request.session.tokens);
  const gmailClient = google.gmail({ version: 'v1', auth: oauth2Client });

  try {
    const rows = await fetchApplications(gmailClient, oauth2Client);
    if (oauth2Client.credentials) request.session.tokens = oauth2Client.credentials;

    const gridRowsHtml = rows
      .map((row) => {
        const detailsLink = `/applications/thread/${encodeURIComponent(row.threadId)}`;
        const latestLocal = row.latestIso ? new Date(row.latestIso).toLocaleString() : '';
        const statusChip =
          row.status === 'Closed'
            ? `<span class="chip chip--closed">Closed</span>`
            : `<span class="chip chip--open">Open</span>`;

        return `
          <tr>
            <td class="cell cell--subject">
              <a href="${detailsLink}" class="subject-link">${escapeHtml(row.subject)}</a>
            </td>
            <td class="cell">${escapeHtml(row.from || '')}</td>
            <td class="cell">${latestLocal}</td>
            <td class="cell cell--center">${statusChip}</td>
            <td class="cell cell--right">
              <button class="btn btn--danger del-btn" data-subject="${escapeHtml(row.subject)}" title="Trash all threads matching this subject">Delete</button>
            </td>
          </tr>
        `;
      })
      .join('');

    const lastUpdated = new Date().toLocaleString();

    response.send(`
      <html>
      <head>
        <meta charset="utf-8" />
        <title>Applications</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <style>
          :root{
            --bg: #0b0413;
            --panel: #1b1030;
            --panel-border: rgba(255,255,255,0.08);
            --text: #f8f7fb;
            --muted: #c9c5d4;
            --purple: #7c3aed;
            --purple-2: #a78bfa;
            --orange: #f97316;
            --green: #22c55e;
            --red: #ef4444;
          }
          *{ box-sizing: border-box; }
          body{
            margin:0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Ubuntu, Cantarell, Noto Sans, sans-serif;
            color: var(--text);
            background: ${pageBackgroundCSS()};
          }
          .wrap{ max-width: 1100px; margin: 24px auto; padding: 0 16px; }
          .topbar{
            display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;
          }
          .title{ margin:0; font-size: 26px; letter-spacing:0.2px; text-shadow:0 2px 12px rgba(0,0,0,0.35); }
          .muted{ color: var(--muted); font-size: 12px; margin-bottom: 12px; text-shadow:0 1px 10px rgba(0,0,0,0.25); }

          .card{
            background: rgba(0,0,0,0.35);
            backdrop-filter: blur(8px);
            border: 1px solid var(--panel-border);
            border-radius: 14px;
            overflow: hidden;
            box-shadow: 0 10px 30px rgba(0,0,0,0.35);
          }

          table{ width:100%; border-collapse: collapse; }
          thead tr{ background: linear-gradient(90deg, rgba(124,58,237,0.22), rgba(249,115,22,0.22)); }
          th, td{ padding: 12px; border-bottom: 1px solid rgba(255,255,255,0.06); }
          th{ text-align:left; color: var(--purple-2); font-weight:700; letter-spacing:0.3px; }
          .cell{ color: var(--text); }
          .cell--subject{ max-width: 520px; }
          .cell--center{ text-align:center; }
          .cell--right{ text-align:right; white-space:nowrap; }

          .subject-link{
            color: #fff; text-decoration: none; font-weight: 600; text-shadow:0 1px 10px rgba(0,0,0,0.35);
          }
          .subject-link:hover{ color: var(--orange); }

          .chip{
            display:inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700;
          }
          .chip--open{
            background: rgba(34,197,94,0.18); color: #86efac; border: 1px solid rgba(34,197,94,0.35);
          }
          .chip--closed{
            background: rgba(239,68,68,0.18); color: #fecaca; border: 1px solid rgba(239,68,68,0.35);
          }

          .btn{
            padding: 8px 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.2);
            background: rgba(255,255,255,0.06); color: #fff; cursor: pointer;
            box-shadow: 0 4px 16px rgba(0,0,0,0.25);
          }
          .btn:hover{ background: rgba(255,255,255,0.12); }
          .btn--danger{ border-color: rgba(239,68,68,0.6); background: linear-gradient(90deg, rgba(239,68,68,0.25), rgba(249,115,22,0.25)); }

          .actions{ display:flex; gap:8px; align-items:center; }
          .signout{ text-decoration:none; }
        </style>
      </head>
      <body>
        <div class="wrap">
          <div class="topbar">
            <h1 class="title">Applications</h1>
            <div class="actions">
              <a href="/logout" class="btn signout">Sign out</a>
            </div>
          </div>

          <div class="muted">Last updated: ${lastUpdated}</div>

          <div class="card">
            <table>
              <thead>
                <tr>
                  <th>Subject</th>
                  <th>From</th>
                  <th>Latest Date</th>
                  <th style="text-align:center;">Status</th>
                  <th style="text-align:right;">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${gridRowsHtml || `<tr><td colspan="5" class="cell" style="text-align:center;color:var(--muted);padding:18px;">No matching applications found.</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>

        <script>
          // Auto-refresh every 30 minutes (1800000 ms)
          setInterval(function(){ window.location.reload(); }, 1800000);

          document.querySelectorAll('.del-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
              const subject = btn.getAttribute('data-subject');
              if (!subject) return;
              const ok = confirm('Trash ALL Gmail threads that match this subject?');
              if (!ok) return;

              try {
                const r = await fetch('/applications/delete-by-subject', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ subject })
                });
                if (!r.ok) {
                  const txt = await r.text();
                  alert('Delete failed: ' + txt);
                } else {
                  location.reload();
                }
              } catch (err) {
                alert('Delete failed.');
              }
            });
          });
        </script>
      </body>
      </html>
    `);
  } catch (e) {
    console.error('[APPLICATIONS ERROR]', e?.response?.data || e);
    response.status(500).send('Failed to build applications grid.');
  }
});

// ---------- Thread Details (full history + Open in Gmail) ----------
app.get('/applications/thread/:id', async (request, response) => {
  if (!request.session.tokens) return response.redirect('/auth');

  const threadId = request.params.id;

  const oauth2Client = getOAuth2Client();
  oauth2Client.setCredentials(request.session.tokens);
  const gmailClient = google.gmail({ version: 'v1', auth: oauth2Client });

  try {
    const tr = await gmailClient.users.threads.get({ userId: 'me', id: threadId, format: 'full' });
    const messages = tr.data.messages || [];

    const subjectForHeader = normalizeSubject(
      header(messages?.[messages.length - 1]?.payload?.headers || [], 'Subject')
    ) || '(no subject)';

    const pieces = messages.map((m, idx) => {
      const hdrs = m.payload?.headers || [];
      const from = header(hdrs, 'From');
      const dateMs = Number(m.internalDate || 0);
      const when = dateMs ? new Date(dateMs).toLocaleString() : '';
      const body = extractMessageText(m.payload);
      const bodyEscaped = escapeHtml(body);

      return `
        <div class="message">
          <div class="message__meta">
            <div class="badge">Message ${idx + 1}</div>
            <div class="meta"><strong>From:</strong> ${escapeHtml(from)}</div>
            <div class="meta"><strong>Date:</strong> ${when}</div>
          </div>
          <pre class="message__body">${bodyEscaped}</pre>
        </div>
      `;
    }).join('');

    const gmailLink = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadId)}`;

    response.send(`
      <html>
      <head>
        <meta charset="utf-8" />
        <title>${escapeHtml(subjectForHeader)}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <style>
          :root{
            --bg: #0b0413;
            --panel: #1b1030;
            --panel-border: rgba(255,255,255,0.08);
            --text: #f8f7fb;
            --muted: #c9c5d4;
            --purple: #7c3aed;
            --orange: #f97316;
          }
          *{ box-sizing: border-box; }
          body{
            margin:0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Ubuntu, Cantarell, Noto Sans, sans-serif;
            color: var(--text);
            background: ${pageBackgroundCSS()};
          }
          .wrap{ max-width: 900px; margin: 24px auto; padding: 0 16px; }
          .topbar{ display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; }
          .title{ margin:0; font-size: 22px; letter-spacing:0.2px; text-shadow:0 2px 12px rgba(0,0,0,0.35); }
          .actions{ display:flex; gap:8px; }
          .btn{
            padding: 8px 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.2);
            background: rgba(255,255,255,0.06); color: #fff; text-decoration:none; cursor: pointer;
            box-shadow: 0 4px 16px rgba(0,0,0,0.25);
          }
          .btn:hover{ background: rgba(255,255,255,0.12); }
          .btn--accent{ border-color: rgba(124,58,237,0.5); background: linear-gradient(90deg, rgba(124,58,237,0.45), rgba(249,115,22,0.45)); }

          .message{
            background: rgba(0,0,0,0.35);
            backdrop-filter: blur(6px);
            border: 1px solid var(--panel-border);
            border-radius: 14px;
            padding: 14px;
            margin-bottom: 12px;
            box-shadow: 0 10px 30px rgba(0,0,0,0.35);
          }
          .message__meta{ margin-bottom: 8px; }
          .meta{ color: var(--muted); font-size: 13px; }
          .badge{
            display:inline-block; background: rgba(124,58,237,0.25); color:#fff; border:1px solid rgba(124,58,237,0.45);
            padding:4px 10px; border-radius:999px; font-size:12px; font-weight:700; margin-bottom:6px;
          }
          .message__body{
            margin: 0; white-space: pre-wrap; word-wrap: break-word; font-size: 14px; line-height: 1.5;
            color: #f5f3ff;
          }
        </style>
      </head>
      <body>
        <div class="wrap">
          <div class="topbar">
            <h1 class="title">${escapeHtml(subjectForHeader)}</h1>
            <div class="actions">
              <a class="btn btn--accent" href="${gmailLink}" target="_blank" rel="noopener">Open in Gmail</a>
              <a class="btn" href="/applications">Back</a>
            </div>
          </div>

          ${pieces || `<div class="message"><div class="meta">No messages in this thread.</div></div>`}
        </div>
      </body>
      </html>
    `);
  } catch (e) {
    console.error('[THREAD VIEW ERROR]', e?.response?.data || e);
    response.status(500).send('Failed to load thread.');
  }
});

// ---------- Delete by Subject (trash all threads matching normalized subject) ----------
app.post('/applications/delete-by-subject', async (request, response) => {
  if (!request.session.tokens) return response.status(401).send('Not signed in');
  const { subject } = request.body || {};
  if (!subject || typeof subject !== 'string') {
    return response.status(400).send('Missing subject');
  }

  const oauth2Client = getOAuth2Client();
  oauth2Client.setCredentials(request.session.tokens);
  const gmailClient = google.gmail({ version: 'v1', auth: oauth2Client });

  try {
    // Escape quotes/backslashes for Gmail subject query
    const escaped = subject.replace(/["\\]/g, '\\$&');
    const q = `subject:"${escaped}"`;

    let nextPageToken = undefined;
    const threadIds = new Set();

    do {
      const r = await gmailClient.users.messages.list({
        userId: 'me',
        q,
        pageToken: nextPageToken,
        maxResults: 100
      });
      (r.data.messages || []).forEach(m => m.threadId && threadIds.add(m.threadId));
      nextPageToken = r.data.nextPageToken;
    } while (nextPageToken);

    for (const tid of threadIds) {
      await gmailClient.users.threads.trash({ userId: 'me', id: tid });
    }

    if (oauth2Client.credentials) request.session.tokens = oauth2Client.credentials;
    return response.status(200).json({ trashedThreads: Array.from(threadIds) });
  } catch (e) {
    console.error('[DELETE BY SUBJECT ERROR]', e?.response?.data || e);
    return response.status(500).send('Failed to trash threads for subject.');
  }
});

// --- Sign out: revoke access token (if present) and destroy session ---
app.get('/logout', async (request, response) => {
  try {
    if (request.session.tokens?.access_token) {
      const oauth2Client = getOAuth2Client();
      await oauth2Client.revokeToken(request.session.tokens.access_token);
    }
  } catch (e) {
    console.warn('[REVOKE WARNING]', e?.response?.data || e);
  } finally {
    request.session.destroy(() => response.redirect('/'));
  }
});

// --- Boot the server ---
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  console.log(`Applications Grid: http://localhost:${PORT}/applications`);
});
