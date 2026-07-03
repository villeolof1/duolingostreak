#!/usr/bin/env node
/*
  Duolingo Streak Checker v2
  Local static server + read-only proxy.
  Node 18+ required for built-in fetch.
*/

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8787);
const ROOT = __dirname;

const FIELD_SETS = [
  [
    'id',
    'username',
    'name',
    'picture',
    'streak',
    'totalXp',
    'xpGoalMetToday',
    'streakData{currentStreak{length,startDate,endDate,lastExtendedDate},previousStreak{length,startDate,endDate},updatedTimeZone}'
  ].join(','),
  'id,username,name,picture,streak,totalXp,xpGoalMetToday,streakData{currentStreak,previousStreak,updatedTimeZone}',
  ''
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(payload);
}

function safeUsername(value) {
  const raw = String(value || '').trim().replace(/^@+/, '');
  if (!raw) return { ok: false, message: 'Enter a Duolingo username.' };
  if (raw.length > 80) return { ok: false, message: 'That username is unusually long.' };
  if (!/^[A-Za-z0-9_.-]+$/.test(raw)) {
    return { ok: false, message: 'Usernames can only contain letters, numbers, dots, hyphens, and underscores.' };
  }
  return { ok: true, username: raw };
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function usernameCandidates(username) {
  return unique([
    username,
    username.toLowerCase(),
    username.toUpperCase(),
  ]);
}

function safeExcerpt(text, n = 360) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
}

async function fetchText(url, label, attempts, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 15000);
  const started = Date.now();

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'Accept': options.accept || 'application/json,text/plain,*/*',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125 Safari/537.36 DuolingoStreakCheckerLocal/2.0',
        'Referer': 'https://www.duolingo.com/',
        'Origin': 'https://www.duolingo.com',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });

    const text = await response.text();
    attempts.push({
      label,
      url: String(url).replace(/([?&]fields=)[^&]+/, '$1…'),
      status: response.status,
      ok: response.ok,
      ms: Date.now() - started,
      excerpt: response.ok ? '' : safeExcerpt(text),
    });

    return { response, text };
  } catch (error) {
    attempts.push({
      label,
      url: String(url).replace(/([?&]fields=)[^&]+/, '$1…'),
      status: 0,
      ok: false,
      ms: Date.now() - started,
      excerpt: error.name === 'AbortError' ? 'Timed out.' : String(error.message || error),
    });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function parseJsonMaybe(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function userFrom2017Search(data, requestedUsername) {
  if (!data || !Array.isArray(data.users)) return null;
  const wanted = requestedUsername.toLowerCase();
  return data.users.find(u => String(u && u.username || '').toLowerCase() === wanted) || data.users[0] || null;
}

function userFromLegacy(data, requestedUsername) {
  if (!data || typeof data !== 'object') return null;
  if (data.user) return data.user;
  if (data.username || data.id || data.site_streak || data.streak) return data;
  return null;
}

function normalizeLegacyUser(user) {
  if (!user || typeof user !== 'object') return user;
  const clone = { ...user };
  if (clone.site_streak != null && clone.streak == null) clone.streak = clone.site_streak;
  if (clone.fullname && !clone.name) clone.name = clone.fullname;
  return clone;
}

function collectObjects(value, out = [], depth = 0) {
  if (!value || depth > 12) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectObjects(item, out, depth + 1);
    return out;
  }
  if (typeof value === 'object') {
    out.push(value);
    for (const item of Object.values(value)) collectObjects(item, out, depth + 1);
  }
  return out;
}

function findLikelyUserObject(root, requestedUsername) {
  const wanted = requestedUsername.toLowerCase();
  const objects = collectObjects(root);
  return objects.find(o => String(o.username || '').toLowerCase() === wanted && (o.id || o.streak || o.streakData || o.totalXp)) ||
         objects.find(o => String(o.username || '').toLowerCase() === wanted) ||
         null;
}

function extractJsonScripts(html) {
  const out = [];
  const nextMatch = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextMatch) out.push(nextMatch[1]);
  const appMatch = html.match(/<script[^>]+id=["']__APP_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (appMatch) out.push(appMatch[1]);
  const jsonScripts = html.matchAll(/<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of jsonScripts) out.push(match[1]);
  return out;
}

function extractUserIdFromHtml(html, username) {
  const wanted = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp('"username"\\s*:\\s*"' + wanted + '"[\\s\\S]{0,600}?"id"\\s*:\\s*(\\d+)', 'i'),
    new RegExp('"id"\\s*:\\s*(\\d+)[\\s\\S]{0,600}?"username"\\s*:\\s*"' + wanted + '"', 'i'),
    /"userId"\s*:\s*(\d+)/i,
    /"id"\s*:\s*(\d+)\s*,\s*"username"\s*:/i,
  ];
  for (const re of patterns) {
    const match = html.match(re);
    if (match) return match[1];
  }
  return null;
}

async function try2017Username(username, attempts) {
  for (const candidate of usernameCandidates(username)) {
    for (const fields of FIELD_SETS) {
      const url = new URL('https://www.duolingo.com/2017-06-30/users');
      url.searchParams.set('username', candidate);
      if (fields) url.searchParams.set('fields', fields);
      const { response, text } = await fetchText(url, `2017 username lookup: ${candidate}${fields ? '' : ' (full)'}`, attempts);
      if (!response.ok) continue;
      const data = parseJsonMaybe(text);
      const user = userFrom2017Search(data, candidate);
      if (user) return { user, source: `2017 username lookup (${candidate})`, rawShape: 'users[]' };
    }
  }
  return null;
}

async function tryLegacyUsername(username, attempts) {
  for (const candidate of usernameCandidates(username)) {
    const url = new URL('https://www.duolingo.com/api/1/users/show');
    url.searchParams.set('username', candidate);
    const { response, text } = await fetchText(url, `legacy username lookup: ${candidate}`, attempts);
    if (!response.ok) continue;
    const data = parseJsonMaybe(text);
    const user = normalizeLegacyUser(userFromLegacy(data, candidate));
    if (user) return { user, source: `legacy username lookup (${candidate})`, rawShape: 'legacy' };
  }
  return null;
}

async function tryProfileHtml(username, attempts) {
  for (const candidate of usernameCandidates(username)) {
    const url = new URL(`https://www.duolingo.com/profile/${encodeURIComponent(candidate)}`);
    const { response, text: html } = await fetchText(url, `profile page probe: ${candidate}`, attempts, { accept: 'text/html,*/*' });
    if (!response.ok || !html) continue;

    for (const script of extractJsonScripts(html)) {
      const parsed = parseJsonMaybe(script);
      const user = findLikelyUserObject(parsed, candidate);
      if (user) return { user: normalizeLegacyUser(user), source: `profile page embedded data (${candidate})`, rawShape: 'html-json' };
    }

    const id = extractUserIdFromHtml(html, candidate);
    if (id) return { id, source: `profile page id probe (${candidate})` };
  }
  return null;
}

async function try2017Id(id, attempts) {
  for (const fields of FIELD_SETS) {
    const url = new URL(`https://www.duolingo.com/2017-06-30/users/${encodeURIComponent(id)}`);
    if (fields) url.searchParams.set('fields', fields);
    const { response, text } = await fetchText(url, `2017 id lookup: ${id}${fields ? '' : ' (full)'}`, attempts);
    if (!response.ok) continue;
    const data = parseJsonMaybe(text);
    if (data && typeof data === 'object') return { user: data, source: `2017 id lookup (${id})`, rawShape: 'user' };
  }
  return null;
}

async function tryLegacyId(id, attempts) {
  const url = new URL('https://www.duolingo.com/api/1/users/show');
  url.searchParams.set('id', id);
  const { response, text } = await fetchText(url, `legacy id lookup: ${id}`, attempts);
  if (!response.ok) return null;
  const data = parseJsonMaybe(text);
  const user = normalizeLegacyUser(userFromLegacy(data, ''));
  return user ? { user, source: `legacy id lookup (${id})`, rawShape: 'legacy' } : null;
}

function directUrls(username) {
  const fields = FIELD_SETS[0];
  const u1 = new URL('https://www.duolingo.com/2017-06-30/users');
  u1.searchParams.set('username', username);
  u1.searchParams.set('fields', fields);

  const u2 = new URL('https://www.duolingo.com/2017-06-30/users');
  u2.searchParams.set('username', username);

  const profile = new URL(`https://www.duolingo.com/profile/${encodeURIComponent(username)}`);
  return { compactApi: String(u1), fullApi: String(u2), profile: String(profile) };
}

async function fetchDuolingoUser(username) {
  const attempts = [];

  const first = await try2017Username(username, attempts).catch(() => null);
  if (first && first.user) return { ok: true, queriedAt: new Date().toISOString(), user: first.user, source: first.source, rawShape: first.rawShape, attempts, directUrls: directUrls(username) };

  const legacy = await tryLegacyUsername(username, attempts).catch(() => null);
  if (legacy && legacy.user) return { ok: true, queriedAt: new Date().toISOString(), user: legacy.user, source: legacy.source, rawShape: legacy.rawShape, attempts, directUrls: directUrls(username) };

  const profile = await tryProfileHtml(username, attempts).catch(() => null);
  if (profile && profile.user) return { ok: true, queriedAt: new Date().toISOString(), user: profile.user, source: profile.source, rawShape: profile.rawShape, attempts, directUrls: directUrls(username) };

  if (profile && profile.id) {
    const byId = await try2017Id(profile.id, attempts).catch(() => null);
    if (byId && byId.user) return { ok: true, queriedAt: new Date().toISOString(), user: byId.user, source: byId.source, rawShape: byId.rawShape, attempts, directUrls: directUrls(username) };

    const legacyById = await tryLegacyId(profile.id, attempts).catch(() => null);
    if (legacyById && legacyById.user) return { ok: true, queriedAt: new Date().toISOString(), user: legacyById.user, source: legacyById.source, rawShape: legacyById.rawShape, attempts, directUrls: directUrls(username) };
  }

  const err = new Error('No public Duolingo streak data was found for that username. The profile can exist but still be hidden from these unauthenticated endpoints, or the exact username may differ. Use the “manual JSON paste” option if the direct API URL works while logged in.');
  err.status = 404;
  err.attempts = attempts;
  err.directUrls = directUrls(username);
  throw err;
}

function serveFile(res, pathname) {
  if (pathname === '/favicon.ico') {
    res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
    res.end();
    return;
  }

  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(ROOT, cleanPath));

  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  const requestUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (requestUrl.pathname === '/api/streak') {
    const checked = safeUsername(requestUrl.searchParams.get('username'));
    if (!checked.ok) return sendJson(res, 400, { ok: false, error: checked.message });

    try {
      const result = await fetchDuolingoUser(checked.username);
      return sendJson(res, 200, result);
    } catch (error) {
      const status = Number(error.status || 502);
      return sendJson(res, status >= 400 && status < 600 ? status : 502, {
        ok: false,
        error: error.message || 'Could not contact Duolingo.',
        attempts: error.attempts || [],
        directUrls: error.directUrls || directUrls(checked.username),
      });
    }
  }

  serveFile(res, decodeURIComponent(requestUrl.pathname));
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}`;
  console.log('\nDuolingo Streak Checker v2 is running.');
  console.log(`Open: ${url}`);
  console.log('Press Ctrl+C to stop.\n');
});
