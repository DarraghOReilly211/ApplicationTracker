require("dotenv").config();

const express = require("express");
const session = require("express-session");
const { google } = require("googleapis");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI,
  SESSION_SECRET,
  PORT: ENV_PORT,
  SCOPES = "https://www.googleapis.com/auth/gmail.modify",
  WALLPAPER,
  DATABASE_URL,
  PG_SSL,
  PG_CA_PATH,
  SINGLE_USER_MODE: ENV_SINGLE_USER_MODE,
} = process.env;

const PORT = Number(ENV_PORT || 8080);
// Toggle for LAN-only single user autologin (set SINGLE_USER_MODE=1 in .env)
const SINGLE_USER_MODE = String(ENV_SINGLE_USER_MODE || "0") === "1";

/* ---------- Postgres (with optional TLS) ---------- */
if (!DATABASE_URL) {
  console.warn(
    "[WARN] DATABASE_URL not set. The app will fail to persist tokens/settings."
  );
}

let ssl = false;
if (
  String(PG_SSL).toLowerCase() === "1" ||
  String(PG_SSL).toLowerCase() === "true"
) {
  ssl = {
    rejectUnauthorized: !!PG_CA_PATH,
    ca: PG_CA_PATH ? fs.readFileSync(PG_CA_PATH, "utf8") : undefined,
  };
}

const pool = new Pool({ connectionString: DATABASE_URL, ssl });

async function dbQuery(text, params) {
  const client = await pool.connect();
  try {
    return await client.query(text, params);
  } finally {
    client.release();
  }
}

// Create tables if missing (idempotent)
async function ensureSchema() {
  await dbQuery(
    `
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      age INTEGER,
      theme TEXT,
      wallpaper TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );`,
    []
  );

  await dbQuery(
    `
    CREATE TABLE IF NOT EXISTS tokens (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      access_token TEXT,
      refresh_token TEXT,
      scope TEXT,
      token_type TEXT,
      expiry_date BIGINT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );`,
    []
  );
}

/* ---------- Basic env checks ---------- */
[
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REDIRECT_URI",
  "SESSION_SECRET",
].forEach((k) => {
  if (!process.env[k] || String(process.env[k]).trim() === "") {
    throw new Error(`Missing ${k} in environment (.env).`);
  }
});

if (!/^[0-9a-z-]+\.apps\.googleusercontent\.com$/i.test(GOOGLE_CLIENT_ID)) {
  throw new Error(
    `GOOGLE_CLIENT_ID doesn't look like a Web OAuth client ID. Value: "${GOOGLE_CLIENT_ID}"`
  );
}

try {
  const redirect = new URL(GOOGLE_REDIRECT_URI);
  if (
    !redirect.pathname ||
    redirect.pathname === "/" ||
    !redirect.protocol.startsWith("http")
  ) {
    throw new Error("Redirect URI must include a path (e.g., /oauth2callback)");
  }
  const redirectPort = Number(
    redirect.port || (redirect.protocol === "https:" ? 443 : 80)
  );
  if (
    (redirect.hostname === "localhost" || redirect.hostname === "127.0.0.1") &&
    redirectPort !== PORT
  ) {
    console.warn(
      `[WARN] PORT (${PORT}) differs from redirect URI port (${redirectPort}).`
    );
  }
} catch (e) {
  throw new Error(
    `GOOGLE_REDIRECT_URI invalid: "${GOOGLE_REDIRECT_URI}". ${e.message}`
  );
}

/* ---------- App + static ---------- */
const app = express();
app.use("/public", express.static(path.join(process.cwd(), "public")));
app.use("/assets", express.static(path.join(process.cwd(), "public")));
app.use(
  "/assets/wallpapers",
  express.static(path.join(process.cwd(), "wallpapers"))
);

app.use(
  session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
  })
);
app.use(express.json());
app.use((_, res, next) => {
  res.set(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate"
  );
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

/* ---------- Dynamic themes (themes.json) ---------- */
const THEMES_JSON = path.join(process.cwd(), "public", "themes.json");
const WALLPAPERS_DIR = path.join(process.cwd(), "wallpapers");

function fileExists(p) {
  try {
    return fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function loadThemes() {
  if (!fileExists(THEMES_JSON)) return [];
  try {
    const raw = fs.readFileSync(THEMES_JSON, "utf8");
    const list = JSON.parse(raw);
    // Only include themes whose wallpaper exists
    return (Array.isArray(list) ? list : []).filter(
      (t) =>
        t &&
        t.key &&
        t.wallpaper &&
        fileExists(path.join(WALLPAPERS_DIR, t.wallpaper))
    );
  } catch (e) {
    console.error("[themes.json parse error]", e);
    return [];
  }
}

let THEMES_CACHE = { at: 0, data: [] };
function getThemes() {
  const now = Date.now();
  if (now - THEMES_CACHE.at > 10_000) {
    THEMES_CACHE = { at: now, data: loadThemes() };
  }
  return THEMES_CACHE.data;
}

app.get("/api/themes", (req, res) => {
  res.json(getThemes());
});

/* ---------- Theme & wallpaper plumbing (legacy support) ---------- */
const themeWallpapers = {
  tree: resolveIfExists(
    path.join(process.cwd(), "wallpapers", "application1.png")
  ),
  bunnies: resolveIfExists(
    path.join(process.cwd(), "wallpapers", "application3.jpg")
  ),
  space: resolveIfExists(
    path.join(process.cwd(), "wallpapers", "application2.jpg")
  ),
};

Object.entries(themeWallpapers).forEach(([name, abs]) => {
  if (abs) app.get(`/wallpaper/${name}`, (req, res) => res.sendFile(abs));
});

if (WALLPAPER && !/^https?:\/\//i.test(WALLPAPER)) {
  const abs = resolveIfExists(WALLPAPER);
  if (abs) app.get("/wallpaper/custom", (req, res) => res.sendFile(abs));
}

function resolveIfExists(p) {
  try {
    const abs = path.isAbsolute(p) ? p : path.resolve(p);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  } catch {}
  return null;
}

function bgCSS(url) {
  const layer = url ? `url('${url}') center / cover no-repeat fixed, ` : "";
  return `
    ${layer}
    radial-gradient(1200px 600px at 20% -10%, rgba(255,255,255,0.08), transparent),
    radial-gradient(1000px 800px at 110% 110%, rgba(0,0,0,0.22), transparent),
    var(--bg)
  `;
}

function getOAuth2Client() {
  return new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI
  );
}

/* ---------- Helpers for default wallpaper ---------- */
function defaultWallpaperUrl() {
  // Prefer dynamic themes.json first
  const themes = getThemes();
  if (themes[0]?.wallpaper) return `/assets/wallpapers/${themes[0].wallpaper}`;
  if (WALLPAPER) {
    if (/^https?:\/\//i.test(WALLPAPER)) return WALLPAPER;
    const local = resolveIfExists(WALLPAPER);
    if (local) return "/wallpaper/custom";
  }
  const first = Object.keys(themeWallpapers).find((k) => !!themeWallpapers[k]);
  return first ? `/wallpaper/${first}` : null;
}

function wallpaperUrlForThemeKey(key) {
  const theme = getThemes().find((t) => t.key === key);
  return theme
    ? `/assets/wallpapers/${theme.wallpaper}`
    : defaultWallpaperUrl();
}

/* ---------- Concurrency helper ---------- */
async function runWithLimit(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;

  async function runner() {
    while (true) {
      const i = index++;
      if (i >= items.length) break;
      try {
        results[i] = await worker(items[i], i);
      } catch (e) {
        results[i] = { error: e };
      }
    }
  }

  const size = Math.max(1, Math.min(limit || 5, items.length || 1));
  await Promise.all(Array.from({ length: size }, runner));
  return results;
}

/* ---------- Single-User Mode middleware (auto-login the only user) ---------- */
// This lets any device on your LAN use the app without doing OAuth again,
// provided there is exactly ONE user row in the DB (your account) and
// SINGLE_USER_MODE=1 is set. Use only on a trusted network.
app.use(async (req, res, next) => {
  if (!SINGLE_USER_MODE) return next();
  try {
    if (req.session.userEmail) return next();
    const r = await dbQuery("SELECT email FROM users LIMIT 2", []);
    if (r.rows.length === 1) {
      req.session.userEmail = r.rows[0].email;
      req.session.singleUserAuto = true;
    }
  } catch (e) {
    // don't block the request if DB lookup fails
  }
  next();
});

/* ---------- Invalid-grant helpers (NEW) ---------- */
function isInvalidGrant(err) {
  const s =
    (err && (err.error_description || err.error || err.message)) ||
    JSON.stringify(err || "");
  return /invalid_grant/i.test(s) || /expired or revoked/i.test(s);
}

async function deleteTokensForEmail(email) {
  await dbQuery(
    `DELETE FROM tokens WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [email]
  );
}

/* ---------- Home (modernized UI, gradient sign-in button) ---------- */
app.get("/", async (req, res) => {
  if (req.session.userEmail) return res.redirect("/applications");

  const wall = defaultWallpaperUrl();
  const initialThemeKey = getThemes()[0]?.key || "tree";

  res.send(`
    <html>
      <head>
        <meta charset="utf-8" />
        <title>Gmail Applications Tracker</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link rel="stylesheet" href="/public/themes.css" />
        ${wall ? `<link rel="preload" as="image" href="${wall}">` : ""}
        <script>
          // Apply saved theme before paint for a snappy feel
          (function(){ try {
            var t = localStorage.getItem('app.theme') || '${initialThemeKey}';
            document.addEventListener('DOMContentLoaded', function(){ document.body.setAttribute('data-theme', t); });
          } catch(e){} })();
        </script>
      </head>
      <body data-theme="${initialThemeKey}" style="background:${bgCSS(
        wall || ""
      )}">
        <div class="wrap" style="min-height:100dvh;display:flex;align-items:center;justify-content:center;">
          <div class="card" style="max-width:720px;width:100%;text-align:center;padding:24px;">
            <h1 class="title" style="margin:0 0 8px;">Gmail Applications Tracker</h1>
            <p class="muted" style="margin:0 0 16px;">Flag job applications as <strong>Open</strong> or <strong>Closed</strong>. Cleaner than digging through your inbox.</p>
            <a class="btn-gradient" href="/auth">Sign in with Google</a>
          </div>
        </div>
      </body>
    </html>
  `);
});

/* ---------- Auth flow ---------- */
app.get("/auth", (req, res) => {
  try {
    const oauth2Client = getOAuth2Client();
    const url = oauth2Client.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      scope: SCOPES.split(/\s+/),
    });
    res.redirect(url);
  } catch (e) {
    console.error("[AUTH URL ERROR]", e?.response?.data || e);
    res.status(500).send("Failed to create auth URL.");
  }
});

app.get("/oauth2callback", async (req, res) => {
  const { code, error, error_description } = req.query;
  if (error)
    return res
      .status(400)
      .send(
        `OAuth error: ${error}${
          error_description ? " - " + error_description : ""
        }`
      );
  if (!code) return res.status(400).send("Missing authorization code");

  try {
    const oauth2Client = getOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
    const profile = await gmail.users.getProfile({ userId: "me" });
    const email = profile.data.emailAddress;
    if (!email) throw new Error("Failed to fetch Gmail profile email");

    req.session.userEmail = email;

    await dbQuery(
      `INSERT INTO users (email, theme, wallpaper)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET updated_at = NOW()`,
      [email, getThemes()[0]?.key || "tree", null]
    );

    await dbQuery(
      `INSERT INTO tokens (user_id, access_token, refresh_token, scope, token_type, expiry_date, updated_at)
       SELECT id, $2, $3, $4, $5, $6, NOW() FROM users WHERE email = $1
       ON CONFLICT (user_id) DO UPDATE SET
         access_token = EXCLUDED.access_token,
         refresh_token = COALESCE(EXCLUDED.refresh_token, tokens.refresh_token),
         scope = EXCLUDED.scope,
         token_type = EXCLUDED.token_type,
         expiry_date = EXCLUDED.expiry_date,
         updated_at = NOW()`,
      [
        email,
        tokens.access_token || null,
        tokens.refresh_token || null,
        tokens.scope || null,
        tokens.token_type || null,
        tokens.expiry_date || null,
      ]
    );

    res.redirect("/applications");
  } catch (e) {
    console.error("[TOKEN EXCHANGE ERROR]", e?.response?.data || e);
    res.status(500).send("Failed to finish sign-in.");
  }
});

/* ---------- Force re-auth (NEW) ---------- */
app.get("/reauth", async (req, res) => {
  try {
    if (!req.session.userEmail && SINGLE_USER_MODE) {
      const r = await dbQuery("SELECT email FROM users LIMIT 2", []);
      if (r.rows.length === 1) req.session.userEmail = r.rows[0].email;
    }
    if (req.session.userEmail) {
      await deleteTokensForEmail(req.session.userEmail).catch(() => {});
    }
  } catch {}
  return res.redirect("/auth");
});

/* ---------- Gmail helpers ---------- */
function normalizeSubject(s) {
  if (!s) return "(no subject)";
  return s.replace(/^\s*(re|fwd?):\s*/gi, "").trim();
}
function header(hdrs, name) {
  const h = (hdrs || []).find(
    (x) => x.name?.toLowerCase() === name.toLowerCase()
  );
  return h ? h.value || "" : "";
}
function partText(part) {
  if (!part) return "";
  if (part.body && part.body.data) {
    const buff = Buffer.from(part.body.data, "base64");
    return buff.toString("utf8");
  }
  if (part.parts && Array.isArray(part.parts)) {
    return part.parts.map(partText).join("\n");
  }
  return "";
}
function htmlToText(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
function extractMessageText(payload) {
  if (!payload) return "";
  const mime = payload.mimeType || "";
  if (mime.includes("text/plain")) return partText(payload);
  if (mime.includes("text/html")) return htmlToText(partText(payload));
  if (payload.parts && Array.isArray(payload.parts)) {
    const plains = payload.parts
      .filter((p) => (p.mimeType || "").includes("text/plain"))
      .map(partText)
      .join("\n");
    const htmls = payload.parts
      .filter((p) => (p.mimeType || "").includes("text/html"))
      .map((p) => htmlToText(partText(p)))
      .join("\n");
    return plains || htmls || payload.parts.map(extractMessageText).join("\n");
  }
  return partText(payload);
}
function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const POSITIVE_TERMS = [
  "apply",
  "applying",
  "applied",
  "application",
  "applications",
  "application received",
  "thank you for applying",
  "thanks for your application",
  "we received your application",
  "has been received",
  "has been submitted",
  "we have received",
  "we’ve received",
  "submission received",
  "your application was successfully submitted",
  "candidate profile",
  "considering your application",
  "we are reviewing",
  "under consideration",
  "your application is now in our system",
  "job application confirmation",
  "successfully applied",
  "applied for the position",
];
const NEGATIVE_TERMS = [
  "unfortunately",
  "regret",
  "unsuccessful",
  "not selected",
  "not moving forward",
  "moving forward with other candidates",
  "pursue other candidates",
  "other candidates",
  "more suitable candidates",
  "declined",
  "reject",
  "rejected",
  "no longer under consideration",
  "won’t be proceeding",
  "won't be proceeding",
  "will not be proceeding",
];

/* ---------- HackerRank detection helpers (NEW) ---------- */
const HR_INVITE_TERMS = [
  "hackerrank test",
  "hackerrank assessment",
  "hackerrank challenge",
  "take-home assessment",
  "coding assessment",
  "technical assessment",
  "start your assessment",
  "begin your assessment",
  "take the assessment",
  "invited to complete",
  "invitation to complete",
  "access your assessment",
  "complete your assessment",
  "start test",
  "start challenge"
];
const HR_COMPLETED_TERMS = [
  "thank you for completing your hackerrank",
  "thank you for completing the hackerrank",
  "your hackerrank submission",
  "we received your hackerrank",
  "completed your hackerrank",
  "submission received on hackerrank",
  "assessment completed",
  "you have completed the assessment",
  "your results are available",
];
const HR_EXPIRED_TERMS = [
  "link has expired",
  "assessment expired",
  "expired assessment",
  "deadline has passed",
  "past due",
  "the link is no longer valid"
];

function containsAny(text, terms) {
  const t = String(text || "").toLowerCase();
  return terms.some((w) => t.includes(w.toLowerCase()));
}

function findHackerRankUrl(text) {
  // pick any URL with hackerrank domain first; otherwise common ATS "take test" links
  const urls = Array.from(
    String(text || "").matchAll(/\bhttps?:\/\/[^\s<>"']+/gi)
  ).map((m) => m[0]);
  const hr = urls.find((u) => /hackerrank\.com/i.test(u));
  if (hr) return hr;
  const ats = urls.find(
    (u) =>
      /(greenhouse|smartrecruiters|lever|workday)/i.test(u) &&
      /assessment|test|challenge|hackerrank/i.test(u)
  );
  return ats || urls[0] || null;
}

function parseDueAt(text, fallbackEpochMs) {
  const t = String(text || "");
  const dateMatch = t.match(
    /(?:by|before|until|deadline|expires on|due on|due by)\s*[:\-]?\s*([A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}(?:\s+\d{1,2}:\d{2}\s*(?:AM|PM)?)?|\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?)/i
  );
  if (dateMatch) {
    const d = new Date(dateMatch[1]);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  // relative phrasing "within X days/hours"
  const rel = t.match(/within\s+(\d+)\s*(day|days|hour|hours)/i);
  if (rel) {
    const n = Number(rel[1]);
    const base = fallbackEpochMs ? new Date(fallbackEpochMs) : new Date();
    if (/hour/i.test(rel[2])) base.setHours(base.getHours() + n);
    else base.setDate(base.getDate() + n);
    return base.toISOString();
  }
  // typical default window: 7 days from invite
  if (fallbackEpochMs) {
    const d = new Date(fallbackEpochMs);
    d.setDate(d.getDate() + 7);
    return d.toISOString();
  }
  return "";
}

async function getUserRow(email) {
  const r = await dbQuery(`SELECT * FROM users WHERE email = $1`, [email]);
  return r.rows[0] || null;
}
async function getUserTokens(email) {
  const r = await dbQuery(
    `
    SELECT t.* FROM tokens t
    JOIN users u ON u.id = t.user_id
    WHERE u.email = $1
  `,
    [email]
  );
  return r.rows[0] || null;
}

async function oauthFromDb(email) {
  const t = await getUserTokens(email);
  if (!t) throw new Error("No tokens for user");
  const oauth2 = getOAuth2Client();
  oauth2.setCredentials({
    access_token: t.access_token || undefined,
    refresh_token: t.refresh_token || undefined,
    scope: t.scope || undefined,
    token_type: t.token_type || undefined,
    expiry_date: t.expiry_date || undefined,
  });
  oauth2.on("tokens", async (tokens) => {
    await dbQuery(
      `
      UPDATE tokens SET
        access_token = COALESCE($2, access_token),
        refresh_token = COALESCE($3, refresh_token),
        scope = COALESCE($4, scope),
        token_type = COALESCE($5, token_type),
        expiry_date = COALESCE($6, expiry_date),
        updated_at = NOW()
      WHERE user_id = (SELECT id FROM users WHERE email = $1)
    `,
      [
        email,
        tokens.access_token || null,
        tokens.refresh_token || null,
        tokens.scope || null,
        tokens.token_type || null,
        tokens.expiry_date || null,
      ]
    );
  });
  return oauth2;
}

/* ---------- Fetch with parallelized threads.get (with HackerRank parsing) ---------- */
async function fetchApplications(gmail) {
  const q = "(apply OR applying OR applied OR application OR applications)";
  const threadIdSet = new Set();
  let nextPageToken = undefined;
  let safety = 0;

  do {
    const r = await gmail.users.messages.list({
      userId: "me",
      q,
      pageToken: nextPageToken,
      maxResults: 100,
    });
    (r.data.messages || []).forEach(
      (m) => m.threadId && threadIdSet.add(m.threadId)
    );
    nextPageToken = r.data.nextPageToken;
    safety += 1;
  } while (nextPageToken && safety < 10);

  const threadIds = Array.from(threadIdSet);

  const threadResults = await runWithLimit(threadIds, 5, async (tid) => {
    return gmail.users.threads.get({ userId: "me", id: tid, format: "full" });
  });

  const results = [];
  for (const tr of threadResults) {
    if (!tr || tr.error) continue;
    const messages = tr.data?.messages || [];
    let latest = 0,
      subj = "",
      from = "";
    let hasPos = false,
      hasNeg = false;

    // HackerRank fields per thread
    let hrUrl = null;
    let hrDueIso = "";
    let hrCompleted = false;
    let hrInviteEpoch = 0;
    let hrDetected = false;
    let hrExplicitExpired = false;

    for (const m of messages) {
      const hdrs = m.payload?.headers || [];
      const s = header(hdrs, "Subject");
      const f = header(hdrs, "From");
      const ts = Number(m.internalDate || 0);
      if (ts > latest) {
        latest = ts;
        subj = s || subj;
        from = f || from;
      }
      const text = (extractMessageText(m.payload) + " " + (s || "")).trim();

      if (containsAny(text, POSITIVE_TERMS)) hasPos = true;
      if (containsAny(text, NEGATIVE_TERMS)) hasNeg = true;

      // HackerRank parsing
      if (!hrCompleted && containsAny(text, HR_COMPLETED_TERMS)) {
        hrCompleted = true;
      }
      if (containsAny(text, HR_EXPIRED_TERMS)) {
        hrExplicitExpired = true;
      }

      const looksHR =
        /hackerrank/i.test(s || "") ||
        /hackerrank/i.test(f || "") ||
        containsAny(text, HR_INVITE_TERMS);

      if (looksHR) {
        hrDetected = true;
        const url = findHackerRankUrl(text);
        if (url && !hrUrl) hrUrl = url;
        if (!hrInviteEpoch || ts < hrInviteEpoch) hrInviteEpoch = ts;
        if (!hrDueIso) hrDueIso = parseDueAt(text, ts);
      }
    }

    if (!hasPos) continue;

    const baseRow = {
      subject: normalizeSubject(subj) || "(no subject)",
      from: from || "",
      latestIso: latest ? new Date(latest).toISOString() : "",
      status: hasNeg ? "Closed" : "Open",
      threadId: tr.data.id,
      count: messages.length,
    };

    if (hrDetected) {
      if (!hrDueIso && hrInviteEpoch) {
        hrDueIso = new Date(hrInviteEpoch + 7 * 24 * 3600 * 1000).toISOString();
      }
      const now = Date.now();
      const dueMs = hrDueIso ? new Date(hrDueIso).getTime() : 0;
      const expired = !hrCompleted && ((dueMs && now > dueMs) || hrExplicitExpired);
      results.push({
        ...baseRow,
        isHackerRank: true,
        hr: {
          url: hrUrl || "",
          dueAt: hrDueIso || "",
          completed: !!hrCompleted,
          expired: !!expired,
        },
      });
    } else {
      results.push({
        ...baseRow,
        isHackerRank: false,
        hr: null,
      });
    }
  }

  // Deduplicate by subject, merge HR info
  const dedup = new Map();
  for (const r of results) {
    const key = r.subject.toLowerCase();
    const seen = dedup.get(key);
    if (!seen) dedup.set(key, r);
    else {
      const closed = seen.status === "Closed" || r.status === "Closed";
      const latestIso =
        new Date(r.latestIso) > new Date(seen.latestIso)
          ? r.latestIso
          : seen.latestIso;

      // merge HR
      const hrA = seen.hr, hrB = r.hr;
      let hr = hrA || hrB || null;
      if (hrA && hrB) {
        const pick =
          (hrA.url && !hrB.url) ? hrA :
          (hrB.url && !hrA.url) ? hrB :
          (hrA.completed && !hrB.completed) ? hrA :
          (hrB.completed && !hrA.completed) ? hrB :
          (hrA.dueAt && hrB.dueAt
            ? (new Date(hrA.dueAt) > new Date(hrB.dueAt) ? hrA : hrB)
            : (hrA.dueAt ? hrA : hrB));
        hr = pick;
      }

      dedup.set(key, {
        ...seen,
        status: closed ? "Closed" : "Open",
        latestIso,
        isHackerRank: !!(seen.isHackerRank || r.isHackerRank),
        hr,
      });
    }
  }
  return Array.from(dedup.values()).sort(
    (a, b) => new Date(b.latestIso) - new Date(a.latestIso)
  );
}

/* ---------- Applications grid (with HackerRank column) ---------- */
app.get("/applications", async (req, res) => {
  if (!req.session.userEmail) return res.redirect("/auth");

  try {
    const user = await getUserRow(req.session.userEmail);

    let oauth2;
    try {
      oauth2 = await oauthFromDb(req.session.userEmail);
    } catch (e) {
      // No stored tokens yet → reauth
      return res.redirect("/reauth");
    }

    const gmail = google.gmail({ version: "v1", auth: oauth2 });

    // Probe profile to force refresh; catch invalid_grant and self-heal
    try {
      await gmail.users.getProfile({ userId: "me" });
    } catch (e) {
      if (isInvalidGrant(e)) {
        await deleteTokensForEmail(req.session.userEmail).catch(() => {});
        return res.redirect("/reauth");
      }
      throw e;
    }

    const rows = await fetchApplications(gmail);

    const total = rows.length;
    const inProcess = rows.filter((r) => r.status === "Open").length;
    const hackerRank = rows.filter((r) => r.isHackerRank).length;

    const themeKey = user?.theme || getThemes()[0]?.key || "tree";
    const lastUpdatedISO = new Date().toISOString();

    const tableRows = rows
      .map((r) => {
        const detailsLink = `/applications/thread/${encodeURIComponent(
          r.threadId
        )}`;
        const chip =
          r.status === "Closed"
            ? `<span class="chip chip--closed">Closed</span>`
            : `<span class="chip chip--open">Open</span>`;
        const hrChip = r.isHackerRank
          ? `<span class="chip chip--hr">HackerRank</span>`
          : "";

        // HackerRank TD content
        let hrTd = "";
        if (r.hr && (r.hr.url || r.hr.dueAt || r.hr.completed || r.hr.expired)) {
          const status = r.hr.completed
            ? "completed"
            : r.hr.expired
            ? "expired"
            : "pending";
          const urlAttr = r.hr.url ? `data-hr-url="${escapeHtml(r.hr.url)}"` : "";
          const dueAttr = r.hr.dueAt ? `data-hr-due="${escapeHtml(r.hr.dueAt)}"` : "";
          const cls =
            status === "completed"
              ? "pill pill--success"
              : status === "expired"
              ? "pill pill--danger"
              : "pill pill--timer";
          const label =
            status === "completed"
              ? "Completed"
              : status === "expired"
              ? "Expired"
              : "Due";

          // For pending we render a time placeholder that JS fills
          const time = status === "pending" ? `<span class="pill__time">—</span>` : "";

          hrTd = `<a ${urlAttr} ${dueAttr} class="${cls}" data-hr-status="${status}" target="_blank" rel="noopener">
                    <span class="pill__label">${label}</span>${time}
                  </a>`;
        } else {
          // Blank if no HackerRank in this application
          hrTd = "";
        }

        return `
        <tr data-status="${r.status}" data-hr="${r.isHackerRank}" data-thread-id="${r.threadId}">
          <td class="cell--center"><input type="checkbox" class="row-check" data-thread-id="${r.threadId}" /></td>
          <td><a href="${detailsLink}" class="subject-link">${escapeHtml(r.subject)}</a> ${hrChip}</td>
          <td>${escapeHtml(r.from || "")}</td>
          <td data-iso="${r.latestIso}"><div class="date-gb"></div><div class="date-us"></div></td>
          <td data-label="HackerRank" class="cell--center">${hrTd}</td>
          <td class="cell--center">${chip}</td>
          <td class="cell--right">
            <button class="btn btn-danger del-btn" data-subject="${escapeHtml(
              r.subject
            )}">Delete</button>
          </td>
        </tr>
      `;
      })
      .join("");

    const wall = wallpaperUrlForThemeKey(themeKey);

    res.send(`
      <html>
        <head>
          <meta charset="utf-8" />
          <title>Applications</title>
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <link rel="stylesheet" href="/public/themes.css" />
          ${wall ? `<link rel="preload" as="image" href="${wall}">` : ""}
          <style>
            th.sortable { cursor: pointer; user-select: none; }
            th.sortable .arrow { font-size: 11px; opacity: .7; margin-left: 6px; }
            .date-gb { font-weight: 600; }
            .date-us { opacity: .9; font-size: 12px; }
            /* small tweak so the table doesn't overflow on mobile when pills are present */
            td a.pill { max-width: 100%; }

            /* HackerRank pill styles */
            :root {
              --hr-blue: #3b82f6; /* default if theme doesn't define */
              --hr-red:  #ef4444; /* default if theme doesn't define */
              --hr-green:#22c55e;
              --pill-fg: #ffffff;
            }
            .pill {
              display:inline-flex;
              align-items:center;
              gap:8px;
              padding:6px 12px;
              border-radius:999px;
              font-weight:700;
              text-decoration:none;
              border:1px solid color-mix(in oklab, var(--border), white 10%);
              box-shadow: 0 6px 16px rgba(0,0,0,.2);
              transition: transform .15s ease, filter .2s ease, background-position .3s ease;
              background-size: 100% 100%;
              color: var(--pill-fg);
              white-space: nowrap;
            }
            .pill:hover { transform: translateY(-1px); filter: brightness(1.02); text-decoration:none; }
            .pill__label { opacity:.95; }
            .pill__time { font-variant-numeric: tabular-nums; }

            .pill--timer {
              /* Will be updated live by JS to reflect urgency. Provide a readable base. */
              background: linear-gradient(90deg, var(--hr-blue) 50%, var(--hr-red) 50%);
            }
            .pill--success {
              background: linear-gradient(90deg, var(--hr-green), color-mix(in oklab, var(--hr-green), black 15%));
              border-color: color-mix(in oklab, var(--hr-green), black 25%);
            }
            .pill--danger {
              background: linear-gradient(90deg, var(--hr-red), color-mix(in oklab, var(--hr-red), black 20%));
              border-color: color-mix(in oklab, var(--hr-red), black 25%);
            }

            /* Responsive addition for the new column label on small screens */
            @media (max-width: 700px) {
              td[data-label="HackerRank"]::before { content: "HackerRank"; }
            }
          </style>
          <script>
            (function(){ try {
              var t = localStorage.getItem('app.theme') || '${escapeHtml(
                themeKey
              )}';
              document.addEventListener('DOMContentLoaded', function(){ document.body.setAttribute('data-theme', t); });
            } catch(e){} })();
          </script>
        </head>
        <body data-theme="${escapeHtml(themeKey)}" style="background:${bgCSS(
      wall || ""
    )}">
          <div class="wrap">
            <div class="topbar">
              <div class="left">
                <h1 class="title">Applications</h1>
                <div class="counters">Last updated: <span id="lastUpdated" data-iso="${lastUpdatedISO}"><span class="date-gb"></span><span class="date-us" style="display:block;"></span></span></div>
                <div class="counters">
                  <span>Total: ${total}</span> |
                  <span>In Process: ${inProcess}</span>
                  ${hackerRank > 0 ? ` | <span>HackerRank: ${hackerRank}</span>` : ""}
                </div>
              </div>
              <div class="actions">
                <input type="text" id="searchInput" placeholder="Search..." class="input" />
                <div class="filters">
                  <button class="btn filter-btn" data-filter="all">All</button>
                  <button class="btn filter-btn" data-filter="open">Open</button>
                  <button class="btn filter-btn" data-filter="closed">Closed</button>
                  <button class="btn filter-btn" data-filter="hackerrank">HackerRank</button>
                  <button class="btn" id="clearFiltersBtn" title="Clear search & filters">Clear Filters</button>
                </div>
                <a class="btn" href="/settings">Settings</a>
                <a class="btn signout" href="/logout">Sign out</a>
              </div>
            </div>

            <div class="card" style="margin-bottom:12px; display:flex; gap:8px; align-items:center;">
              <label style="display:flex; align-items:center; gap:8px;">
                <input type="checkbox" id="selectAll" />
                <span class="muted">Select All</span>
              </label>
              <button class="btn btn-danger" id="deleteSelectedBtn">Delete Selected</button>
            </div>

            <div class="card">
              <table id="appsTable">
                <thead>
                  <tr>
                    <th class="cell--center"><!-- checkbox column --></th>
                    <th class="sortable" data-sort-key="subject">Subject <span class="arrow"></span></th>
                    <th class="sortable" data-sort-key="from">From <span class="arrow"></span></th>
                    <th class="sortable" data-sort-key="date">Latest Date <span class="arrow"></span></th>
                    <th class="cell--center">HackerRank</th>
                    <th style="text-align:center;" class="sortable" data-sort-key="status">Status <span class="arrow"></span></th>
                    <th style="text-align:right;">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${
                    tableRows ||
                    `<tr><td colspan="7" class="cell--center muted">No matching applications found.</td></tr>`
                  }
                </tbody>
              </table>
            </div>
          </div>

          <script>
            // ---- Date formatting helpers (dual format) ----
            function fmtGB(iso){
              if(!iso) return '';
              const d = new Date(iso);
              const dd = String(d.getDate()).padStart(2,'0');
              const mm = String(d.getMonth()+1).padStart(2,'0');
              const yyyy = d.getFullYear();
              return dd + '/' + mm + '/' + yyyy; // 22/10/2024
            }
            function fmtUSWithTime(iso){
              if(!iso) return '';
              const d = new Date(iso);
              return d.toLocaleString('en-US', {
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: 'numeric', minute: '2-digit', second: '2-digit',
                hour12: true
              }); // 10/22/2024, 1:07:38 PM
            }
            function hydrateDates(){
              // table cells
              document.querySelectorAll('#appsTable td[data-iso]').forEach(td=>{
                const iso = td.getAttribute('data-iso') || '';
                const gb = td.querySelector('.date-gb');
                const us = td.querySelector('.date-us');
                if (gb) gb.textContent = fmtGB(iso);
                if (us) us.textContent = fmtUSWithTime(iso);
              });
              // last updated
              const lu = document.getElementById('lastUpdated');
              if (lu){
                const iso = lu.getAttribute('data-iso') || '';
                const gb = lu.querySelector('.date-gb');
                const us = lu.querySelector('.date-us');
                if (gb) gb.textContent = fmtGB(iso);
                if (us) us.textContent = fmtUSWithTime(iso);
              }
            }

            // --- Load themes for wallpaper/color hydration after boot ---
            let THEMES = [];
            async function ensureThemes(){
              if (THEMES.length) return THEMES;
              try { THEMES = await (await fetch('/api/themes')).json(); } catch(e){}
              return THEMES;
            }
            async function applyThemeFromKey(key){
              const themes = await ensureThemes();
              const t = themes.find(x => x.key === key) || themes[0];
              if (!t) return;
              document.body.setAttribute('data-theme', t.key);
              localStorage.setItem('app.theme', t.key);
              const url = '/assets/wallpapers/' + t.wallpaper;
              document.body.style.background = (function(u){
                const layer = "url('" + u + "') center / cover no-repeat fixed, ";
                return layer
                  + "radial-gradient(1200px 600px at 20% -10%, rgba(255,255,255,0.08), transparent),"
                  + "radial-gradient(1000px 800px at 110% 110%, rgba(0,0,0,0.22), transparent),"
                  + "var(--bg)";
              })(url);
              if (t.colors) {
                const root = document.documentElement;
                const map = {
                  '--accent': t.colors.accent,
                  '--bg': t.colors.bg,
                  '--panel': t.colors.panel,
                  '--border': t.colors.border,
                  '--text': t.colors.text,
                  '--muted-fg': t.colors.mutedFg,
                  '--link': t.colors.link,
                  '--counter-fg': t.colors.counterFg
                };
                Object.entries(map).forEach(([k,v]) => v && root.style.setProperty(k, v));
              }
            }
            applyThemeFromKey(document.body.getAttribute('data-theme') || 'tree');

            // --- Auto refresh every 30 minutes ---
            setInterval(() => window.location.reload(), 1800000);

            // --- Delete by subject (single) ---
            document.querySelectorAll('.del-btn').forEach(btn => {
              btn.addEventListener('click', async () => {
                const subject = btn.getAttribute('data-subject');
                if (!subject) return;
                if (!confirm('Trash ALL Gmail threads that match this subject?')) return;
                const r = await fetch('/applications/delete-by-subject', {
                  method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ subject })
                });
                if (!r.ok) alert('Delete failed: ' + (await r.text())); else location.reload();
              });
            });

            // --- Filters & Search (persisted) ---
            const searchInput = document.getElementById('searchInput');
            const rows = () => Array.from(document.querySelectorAll('#appsTable tbody tr'));
            const FILTER_KEY = 'apps.activeFilter';
            const SEARCH_KEY = 'apps.search';

            function apply(term, activeFilter){
              rows().forEach(r => {
                const status = (r.getAttribute('data-status')||'').toLowerCase();
                const hr = r.getAttribute('data-hr') === 'true';
                let show = true;
                if (activeFilter === 'open') show = status === 'open';
                if (activeFilter === 'closed') show = status === 'closed';
                if (activeFilter === 'hackerrank') show = hr;
                if (activeFilter === 'all' || !activeFilter) show = show && true;
                if (show && term) show = r.textContent.toLowerCase().includes(term);
                r.style.display = show ? '' : 'none';
              });
            }

            function setActiveFilter(f) {
              localStorage.setItem(FILTER_KEY, f);
              document.querySelectorAll('.filter-btn').forEach(b=>b.classList.remove('active'));
              const btn = document.querySelector('.filter-btn[data-filter="'+f+'"]');
              if (btn) btn.classList.add('active');
              apply(searchInput.value.toLowerCase(), f);
            }

            // Restore persisted search + filter
            const savedSearch = localStorage.getItem(SEARCH_KEY) || '';
            const savedFilter = localStorage.getItem(FILTER_KEY) || 'all';
            searchInput.value = savedSearch;
            setActiveFilter(savedFilter);

            searchInput.addEventListener('input', () => {
              const term = searchInput.value.toLowerCase();
              localStorage.setItem(SEARCH_KEY, searchInput.value);
              const activeBtn = document.querySelector('.filter-btn.active');
              const filter = activeBtn ? activeBtn.dataset.filter : 'all';
              apply(term, filter);
            });

            document.querySelectorAll('.filter-btn').forEach(btn => {
              btn.addEventListener('click', () => setActiveFilter(btn.dataset.filter));
            });

            document.getElementById('clearFiltersBtn').addEventListener('click', () => {
              searchInput.value = '';
              localStorage.removeItem(SEARCH_KEY);
              setActiveFilter('all');
            });

            // Default active filter highlight if none exists
            if (!document.querySelector('.filter-btn.active')) {
              document.querySelector('.filter-btn[data-filter="all"]').classList.add('active');
            }

            // --- Sorting (persisted) ---
            const SORT_KEY = 'apps.sort';
            const ths = document.querySelectorAll('th.sortable');
            const sortState = JSON.parse(localStorage.getItem(SORT_KEY) || '{"key":"date","dir":"desc"}');

            function updateSortIndicators() {
              ths.forEach(th => {
                const k = th.getAttribute('data-sort-key');
                const arrow = th.querySelector('.arrow');
                if (!arrow) return;
                if (k === sortState.key) {
                  arrow.textContent = sortState.dir === 'asc' ? '▲' : '▼';
                } else {
                  arrow.textContent = '';
                }
              });
            }

            function sortRows(key, dir) {
              const tbody = document.querySelector('#appsTable tbody');
              const list = rows();
              list.sort((a,b) => {
                let av, bv;
                if (key === 'date') {
                  av = new Date(a.querySelector('td[data-iso]')?.getAttribute('data-iso') || 0).getTime();
                  bv = new Date(b.querySelector('td[data-iso]')?.getAttribute('data-iso') || 0).getTime();
                } else if (key === 'subject') {
                  av = (a.children[1]?.innerText || '').toLowerCase();
                  bv = (b.children[1]?.innerText || '').toLowerCase();
                } else if (key === 'from') {
                  av = (a.children[2]?.innerText || '').toLowerCase();
                  bv = (b.children[2]?.innerText || '').toLowerCase();
                } else if (key === 'status') {
                  av = (a.getAttribute('data-status') || '').toLowerCase();
                  bv = (b.getAttribute('data-status') || '').toLowerCase();
                } else {
                  av = a.innerText.toLowerCase(); bv = b.innerText.toLowerCase();
                }
                if (av < bv) return dir === 'asc' ? -1 : 1;
                if (av > bv) return dir === 'asc' ? 1 : -1;
                return 0;
              });
              list.forEach(tr => tbody.appendChild(tr));
              // Re-apply filter+search after sort
              const activeBtn = document.querySelector('.filter-btn.active');
              const filter = activeBtn ? activeBtn.dataset.filter : 'all';
              apply(searchInput.value.toLowerCase(), filter);
              hydrateDates(); // ensure date text stays rendered after reflow
            }

            ths.forEach(th => {
              th.addEventListener('click', () => {
                const key = th.getAttribute('data-sort-key');
                if (sortState.key === key) {
                  sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
                } else {
                  sortState.key = key;
                  sortState.dir = key === 'date' ? 'desc' : 'asc';
                }
                localStorage.setItem(SORT_KEY, JSON.stringify(sortState));
                updateSortIndicators();
                sortRows(sortState.key, sortState.dir);
              });
            });

            updateSortIndicators();
            sortRows(sortState.key, sortState.dir);

            // --- Multi-select delete ---
            const selectAll = document.getElementById('selectAll');
            const deleteSelectedBtn = document.getElementById('deleteSelectedBtn');

            function allCheckboxes() {
              return Array.from(document.querySelectorAll('.row-check'));
            }
            function selectedIds() {
              return allCheckboxes().filter(c => c.checked).map(c => c.getAttribute('data-thread-id'));
            }
            selectAll.addEventListener('change', () => {
              const checked = selectAll.checked;
              allCheckboxes().forEach(c => { c.checked = checked; });
            });

            deleteSelectedBtn.addEventListener('click', async () => {
              const ids = selectedIds();
              if (!ids.length) return alert('No rows selected.');
              if (!confirm('Trash ' + ids.length + ' selected thread(s)?')) return;
              const r = await fetch('/applications/delete-batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ threadIds: ids })
              });
              if (!r.ok) return alert('Batch delete failed: ' + (await r.text()));
              location.reload();
            });

            // Initial date rendering
            hydrateDates();

            // --- HackerRank countdown pill logic ---
            const BLUE = getComputedStyle(document.documentElement).getPropertyValue('--hr-blue').trim() || '#3b82f6';
            const RED  = getComputedStyle(document.documentElement).getPropertyValue('--hr-red').trim()  || '#ef4444';

            function fmtDHMS(ms){
              if (ms <= 0) return '00d 00h 00m 00s';
              const s = Math.floor(ms/1000);
              const d = Math.floor(s / 86400);
              const h = Math.floor((s % 86400) / 3600);
              const m = Math.floor((s % 3600) / 60);
              const sec = s % 60;
              function pad(n){ return String(n).padStart(2,'0'); }
              return pad(d)+'d '+pad(h)+'h '+pad(m)+'m '+pad(sec)+'s';
            }

            function updateHrPill(pill){
              const status = pill.getAttribute('data-hr-status');
              if (status === 'completed') {
                pill.removeAttribute('href');
                return;
              }
              const dueIso = pill.getAttribute('data-hr-due');
              const url = pill.getAttribute('data-hr-url');
              if (url) pill.setAttribute('href', url);
              if (!dueIso || status === 'expired') return;

              const due = new Date(dueIso).getTime();
              const now = Date.now();

              // Establish a total window for gradient calc:
              // If we have a stored starting point use that; otherwise approximate 6d window
              if (!pill.__hrWindowStart) {
                // infer a start time so gradient has room to breathe
                pill.__hrWindowStart = Math.min(now, due - 6*24*3600*1000);
              }
              const totalWindow = Math.max(1, due - pill.__hrWindowStart);
              const remaining = Math.max(0, due - now);

              // dynamic gradient: red area grows as time approaches zero
              // redPct = percentage of pill that's red (0% far away → 100% at deadline)
              const redPct = Math.min(100, Math.max(0, 100 - (remaining / totalWindow) * 100));
              const bluePct = 100 - redPct;

              pill.style.background = \`linear-gradient(90deg, \${BLUE} \${bluePct}%, \${RED} \${bluePct}%)\`;

              const t = pill.querySelector('.pill__time');
              if (t) t.textContent = fmtDHMS(remaining);

              if (remaining <= 0) {
                // Switch to expired state
                pill.classList.remove('pill--timer');
                pill.classList.add('pill--danger');
                pill.removeAttribute('data-hr-due');
                pill.setAttribute('data-hr-status', 'expired');
                const label = pill.querySelector('.pill__label');
                if (label) label.textContent = 'Expired';
                if (t) t.remove();
              }
            }

            function tickAllPills(){
              document.querySelectorAll('.pill.pill--timer[data-hr-due]').forEach(updateHrPill);
            }

            // Seed any timer pills with an immediate update then every second
            tickAllPills();
            setInterval(tickAllPills, 1000);
          </script>
        </body>
      </html>
    `);
  } catch (e) {
    console.error("[APPLICATIONS ERROR]", e?.response?.data || e);
    res.status(500).send("Failed to build applications grid.");
  }
});

/* ---------- Thread details (modernized UI, dual date formats) ---------- */
app.get("/applications/thread/:id", async (req, res) => {
  if (!req.session.userEmail) return res.redirect("/auth");

  try {
    const user = await getUserRow(req.session.userEmail);
    const theme = user?.theme || getThemes()[0]?.key || "tree";

    const oauth2 = await oauthFromDb(req.session.userEmail);
    const gmail = google.gmail({ version: "v1", auth: oauth2 });

    const tr = await gmail.users.threads.get({
      userId: "me",
      id: req.params.id,
      format: "full",
    });
    const messages = tr.data.messages || [];
    const subject =
      normalizeSubject(
        header(
          messages?.[messages.length - 1]?.payload?.headers || [],
          "Subject"
        )
      ) || "(no subject)";

    const pieces = messages
      .map((m, i) => {
        const hdrs = m.payload?.headers || [];
        const from = header(hdrs, "From");
        const whenISO = Number(m.internalDate || 0)
          ? new Date(Number(m.internalDate)).toISOString()
          : "";
        const body = escapeHtml(extractMessageText(m.payload));
        return `
        <div class="card" style="margin:12px 0;">
          <div class="muted" style="display:flex;gap:16px;flex-wrap:wrap;">
            <span class="chip">Message ${i + 1}</span>
            <span><strong>From:</strong> ${escapeHtml(from)}</span>
            <span><strong>Date:</strong> <span class="js-date" data-iso="${whenISO}"><span class="date-gb"></span><span class="date-us" style="display:block;"></span></span></span>
          </div>
          <pre class="message__body" style="white-space:pre-wrap;margin:12px 0 0;">${body}</pre>
        </div>
      `;
      })
      .join("");

    const wall = wallpaperUrlForThemeKey(theme);

    res.send(`
      <html>
        <head>
          <meta charset="utf-8" />
          <title>${escapeHtml(subject)}</title>
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <link rel="stylesheet" href="/public/themes.css" />
          ${wall ? `<link rel="preload" as="image" href="${wall}">` : ""}
          <style>
            .date-gb { font-weight: 600; }
            .date-us { opacity: .9; font-size: 12px; }
          </style>
        </head>
        <body data-theme="${escapeHtml(theme)}" style="background:${bgCSS(
      wall || ""
    )}">
          <div class="wrap">
            <div class="topbar">
              <h1 class="title" style="margin:0;">${escapeHtml(subject)}</h1>
              <div class="actions">
                <a class="btn" href="/applications">Back</a>
              </div>
            </div>

            ${
              pieces ||
              '<div class="card"><div class="muted">No messages in this thread.</div></div>'
            }
          </div>

          <script>
            function fmtGB(iso){
              if(!iso) return '';
              const d = new Date(iso);
              const dd = String(d.getDate()).padStart(2,'0');
              const mm = String(d.getMonth()+1).padStart(2,'0');
              const yyyy = d.getFullYear();
              return dd + '/' + mm + '/' + yyyy;
            }
            function fmtUSWithTime(iso){
              if(!iso) return '';
              const d = new Date(iso);
              return d.toLocaleString('en-US', {
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: 'numeric', minute: '2-digit', second: '2-digit',
                hour12: true
              });
            }
            function hydrateThreadDates(){
              document.querySelectorAll('.js-date').forEach(el=>{
                const iso = el.getAttribute('data-iso') || '';
                const gb = el.querySelector('.date-gb');
                const us = el.querySelector('.date-us');
                if (gb) gb.textContent = fmtGB(iso);
                if (us) us.textContent = fmtUSWithTime(iso);
              });
            }
            hydrateThreadDates();
          </script>
        </body>
      </html>
    `);
  } catch (e) {
    console.error("[THREAD VIEW ERROR]", e?.response?.data || e);
    res.status(500).send("Failed to load thread.");
  }
});

/* ---------- Delete by subject (parallelized trash) ---------- */
app.post("/applications/delete-by-subject", async (req, res) => {
  if (!req.session.userEmail) return res.status(401).send("Not signed in");
  const { subject } = req.body || {};
  if (!subject) return res.status(400).send("Missing subject");

  try {
    const oauth2 = await oauthFromDb(req.session.userEmail);
    const gmail = google.gmail({ version: "v1", auth: oauth2 });

    const escaped = subject.replace(/["\\]/g, "\\$&");
    const q = `subject:"${escaped}"`;

    let next;
    const threadIds = new Set();
    do {
      const r = await gmail.users.messages.list({
        userId: "me",
        q,
        pageToken: next,
        maxResults: 100,
      });
      (r.data.messages || []).forEach(
        (m) => m.threadId && threadIds.add(m.threadId)
      );
      next = r.data.nextPageToken;
    } while (next);

    const ids = Array.from(threadIds);
    await runWithLimit(ids, 5, (tid) =>
      gmail.users.threads.trash({ userId: "me", id: tid })
    );

    res.status(200).json({ trashedThreads: ids });
  } catch (e) {
    console.error("[DELETE BY SUBJECT ERROR]", e?.response?.data || e);
    res.status(500).send("Failed to trash threads.");
  }
});

/* ---------- Batch delete by explicit threadIds (parallelized) ---------- */
app.post("/applications/delete-batch", async (req, res) => {
  if (!req.session.userEmail) return res.status(401).send("Not signed in");
  const { threadIds } = req.body || {};
  if (!Array.isArray(threadIds) || !threadIds.length)
    return res.status(400).send("Missing threadIds");

  try {
    const oauth2 = await oauthFromDb(req.session.userEmail);
    const gmail = google.gmail({ version: "v1", auth: oauth2 });

    await runWithLimit(threadIds, 5, (tid) =>
      gmail.users.threads.trash({ userId: "me", id: tid })
    );

    res.status(200).json({ trashedThreads: threadIds });
  } catch (e) {
    console.error("[DELETE BATCH ERROR]", e?.response?.data || e);
    res.status(500).send("Failed to trash selected threads.");
  }
});

/* ---------- Settings page + save (themes from /api/themes) ---------- */
app.get("/settings", async (req, res) => {
  if (!req.session.userEmail) return res.redirect("/auth");
  const user = await getUserRow(req.session.userEmail);
  const theme = user?.theme || getThemes()[0]?.key || "tree";
  const name = user?.name || "";
  const age = user?.age ?? "";
  const wallpaper = user?.wallpaper || "";

  const wall = wallpaperUrlForThemeKey(theme);

  res.send(`
    <html>
      <head>
        <meta charset="utf-8" />
        <title>Settings</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link rel="stylesheet" href="/public/themes.css" />
        ${wall ? `<link rel="preload" as="image" href="${wall}">` : ""}
      </head>
      <body data-theme="${escapeHtml(theme)}" style="background:${bgCSS(
        wall || ""
      )}">
        <div class="wrap">
          <div class="topbar">
            <h1 class="title">Settings</h1>
            <div class="actions">
              <a class="btn" href="/applications">Back</a>
              <a class="btn signout" href="/logout">Sign out</a>
            </div>
          </div>

          <div class="card" style="padding:16px;">
            <form id="settingsForm" class="form">
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
                <label> Name<br/><input type="text" id="name" value="${escapeHtml(
                  name
                )}" class="input" /></label>
                <label> Age<br/><input type="number" id="age" value="${escapeHtml(
                  age
                )}" class="input" /></label>
              </div>

              <div style="margin-top:12px;">
                <label> Theme<br/>
                  <select id="theme" class="input"></select>
                </label>
              </div>

              <div style="margin-top:12px;">
                <label> Wallpaper (URL or local path)<br/>
                <input type="text" id="wallpaper" value="${escapeHtml(
                  wallpaper
                )}" class="input" placeholder="https://... or ./images/bg.jpg" />
                </label>
                <div class="muted" style="margin-top:6px;">If local, the server will try to serve it at <code>/wallpaper/custom</code> if readable.</div>
              </div>

              <div style="display:flex;gap:8px;margin-top:16px;">
                <button type="submit" class="btn">Save</button>
                <button type="button" id="previewBtn" class="btn">Preview Theme</button>
                <button type="button" id="randomThemeBtn" class="btn">Random Theme</button>
              </div>
            </form>
          </div>
        </div>

        <script>
          // Populate themes from API (dynamic)
          async function loadThemesIntoSelect(current) {
            try {
              const r = await fetch('/api/themes');
              const themes = await r.json();
              const sel = document.getElementById('theme');
              sel.innerHTML = '';
              for (const t of themes) {
                const opt = document.createElement('option');
                opt.value = t.key;
                opt.textContent = t.name || t.key;
                if (t.key === current) opt.selected = true;
                sel.appendChild(opt);
              }
            } catch (e) {}
          }

          (function boot(){
            const saved = localStorage.getItem('app.theme') || '${escapeHtml(
              theme
            )}';
            document.body.setAttribute('data-theme', saved);
            loadThemesIntoSelect(saved);
          })();

          function applyThemeKey(key){
            localStorage.setItem('app.theme', key);
            document.body.setAttribute('data-theme', key);
            // Update wallpaper quickly using themes API
            fetch('/api/themes').then(r=>r.json()).then(list=>{
              const t = list.find(x=>x.key===key) || list[0];
              if (!t) return;
              const url = '/assets/wallpapers/' + t.wallpaper;
              const layer = "url('" + url + "') center / cover no-repeat fixed, ";
              document.body.style.background =
                layer + "radial-gradient(1200px 600px at 20% -10%, rgba(255,255,255,0.08), transparent),"
                + "radial-gradient(1000px 800px at 110% 110%, rgba(0,0,0,0.22), transparent),var(--bg)";
              if (t.colors) {
                const root = document.documentElement;
                const map = {
                  '--accent': t.colors.accent,
                  '--bg': t.colors.bg,
                  '--panel': t.colors.panel,
                  '--border': t.colors.border,
                  '--text': t.colors.text,
                  '--muted-fg': t.colors.mutedFg,
                  '--link': t.colors.link
                };
                Object.entries(map).forEach(([k,v]) => v && root.style.setProperty(k, v));
              }
            });
          }

          document.getElementById('previewBtn').addEventListener('click', ()=>{
            applyThemeKey(document.getElementById('theme').value);
          });

          document.getElementById('settingsForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const payload = {
              name: document.getElementById('name').value,
              age: Number(document.getElementById('age').value || 0) || null,
              theme: document.getElementById('theme').value,
              wallpaper: document.getElementById('wallpaper').value || null,
            };
            const r = await fetch('/settings', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload) });
            if (!r.ok) return alert('Save failed: ' + (await r.text()));
            localStorage.setItem('app.theme', payload.theme);
            alert('Saved!');
            window.location.href = '/applications';
          });

          document.getElementById('randomThemeBtn').addEventListener('click', async () => {
            try {
              const list = await (await fetch('/api/themes')).json();
              if (!list.length) return;
              const pick = list[Math.floor(Math.random()*list.length)];
              document.getElementById('theme').value = pick.key;
              applyThemeKey(pick.key);
              await fetch('/api/theme', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ theme: pick.key }) });
            } catch(e){}
          });
        </script>
      </body>
    </html>
  `);
});

app.post("/settings", async (req, res) => {
  if (!req.session.userEmail) return res.status(401).send("Not signed in");

  const { name, age, theme, wallpaper } = req.body || {};
  try {
    await dbQuery(
      `
      UPDATE users
         SET name = $2,
             age = $3,
             theme = $4,
             wallpaper = $5,
             updated_at = NOW()
       WHERE email = $1
    `,
      [
        req.session.userEmail,
        name || null,
        Number(age) || null,
        theme || null,
        wallpaper || null,
      ]
    );

    if (wallpaper && !/^https?:\/\//i.test(wallpaper)) {
      const abs = resolveIfExists(wallpaper);
      if (abs) app.get("/wallpaper/custom", (req2, res2) => res2.sendFile(abs));
    }
    res.status(200).json({ ok: true });
  } catch (e) {
    console.error("[SETTINGS SAVE ERROR]", e);
    res.status(500).send("Failed to save settings.");
  }
});

/* ---------- Persist chosen theme + random ---------- */
app.post("/api/theme", async (req, res) => {
  if (!req.session.userEmail) return res.status(401).send("Not signed in");
  const { theme } = req.body || {};
  if (!theme) return res.status(400).send("Missing theme");

  try {
    await dbQuery(
      `UPDATE users SET theme = $2, updated_at = NOW() WHERE email = $1`,
      [req.session.userEmail, theme]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error("[THEME SAVE ERROR]", e);
    res.status(500).send("Failed to save theme.");
  }
});

app.post("/api/theme/random", async (req, res) => {
  if (!req.session.userEmail) return res.status(401).send("Not signed in");
  const themes = getThemes();
  const theme = themes.length
    ? themes[Math.floor(Math.random() * themes.length)].key
    : "tree";
  try {
    await dbQuery(
      `UPDATE users SET theme = $2, updated_at = NOW() WHERE email = $1`,
      [req.session.userEmail, theme]
    );
  } catch {}
  res.json({ theme });
});

/* ---------- Logout ---------- */
app.get("/logout", async (req, res) => {
  try {
    if (req.session.userEmail) {
      if (!SINGLE_USER_MODE) {
        const oauth2 = await oauthFromDb(req.session.userEmail).catch(() => null);
        const tokens = oauth2?.credentials;
        if (tokens?.access_token) await oauth2.revokeToken(tokens.access_token);
      }
    }
  } catch (e) {
    console.warn("[REVOKE WARNING]", e?.response?.data || e);
  } finally {
    req.session.destroy(() => res.redirect("/"));
  }
});

/* ---------- Boot ---------- */
(async () => {
  try {
    await ensureSchema();
  } catch (e) {
    console.error("[DB SCHEMA INIT ERROR]", e);
    process.exit(1);
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server on http://0.0.0.0:${PORT}`);
    console.log(`Grid:   http://localhost:${PORT}/applications`);
    console.log(`Config: http://localhost:${PORT}/settings`);
    if (SINGLE_USER_MODE) {
      console.log("[INFO] SINGLE_USER_MODE is ON — the only user in DB will be auto-logged in for all clients on this network.");
    }
  });
})();
