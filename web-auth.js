const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const store = require('./database.js');
const portalApi = require('./portal-api.js');

const ROOT = __dirname;
const COOKIE_NAME = 'njrp_session';
const OAUTH_STATE_COOKIE = 'njrp_oauth_state';
const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const sessions = new Map();
const memberCache = new Map();
const PORTAL_DATA_PATH = path.join(ROOT, 'data', 'staffPortal.json');
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');

function loadEnvFile() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;

  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((part) => {
    const separator = part.indexOf('=');
    if (separator < 0) return ['', ''];
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    try {
      return [key, decodeURIComponent(value)];
    } catch {
      return [key, ''];
    }
  }).filter(([key]) => key));
}

function cookieOptions(req, maxAge) {
  const secure = process.env.NODE_ENV === 'production' || req.headers['x-forwarded-proto'] === 'https';
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function safeUser(user) {
  return {
    id: user.id,
    username: user.username,
    global_name: user.global_name || null,
    avatar: user.avatar || null,
  };
}

function configuredRoleIds(...keys) {
  return [...new Set(keys.flatMap((key) => (process.env[key] || '').split(',').map((id) => id.trim()).filter(Boolean)))];
}

function readPortalData() {
  try {
    const value = JSON.parse(fs.readFileSync(PORTAL_DATA_PATH, 'utf8'));
    return { timeAdjustments: Array.isArray(value.timeAdjustments) ? value.timeAdjustments : [] };
  } catch {
    return { timeAdjustments: [] };
  }
}

function savePortalData(data) {
  fs.mkdirSync(path.dirname(PORTAL_DATA_PATH), { recursive: true });
  fs.writeFileSync(PORTAL_DATA_PATH, JSON.stringify(data, null, 2));
}

async function fetchGuildMember(userId) {
  const config = require('./config.js');
  const guildId = process.env.DISCORD_GUILD_ID || config.GUILD_ID;
  const botToken = process.env.DISCORD_BOT_TOKEN || config.DISCORD_TOKEN;
  if (!guildId || !botToken) throw new Error('The Discord guild ID or bot token is not configured.');

  const cached = memberCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}`, {
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Discord member lookup failed (${response.status}).`);
  const member = await response.json();
  memberCache.set(userId, { value: member, expiresAt: Date.now() + 15000 });
  return member;
}

function loadActiveShifts() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shifts.json'), 'utf8'));
  } catch {
    return {};
  }
}

function loadShiftHistory() {
  try {
    const history = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shiftHistory.json'), 'utf8'));
    return Array.isArray(history) ? history : [];
  } catch {
    return [];
  }
}

function trackedShiftTotals(history, adjustments, activeShifts) {
  const totals = {};
  for (const shift of history) totals[shift.userId] = (totals[shift.userId] || 0) + Number(shift.minutes || 0);
  for (const [userId, shift] of Object.entries(activeShifts || {})) {
    const now = Date.now();
    const activeMs = Math.max(0, now - Number(shift.startedAt || now) - Number(shift.breakTotalMs || 0)
      - (shift.status === 'break' && shift.breakStartedAt ? now - Number(shift.breakStartedAt) : 0));
    totals[userId] = (totals[userId] || 0) + Math.floor(activeMs / 60000);
  }
  for (const item of adjustments) totals[item.targetUserId] = (totals[item.targetUserId] || 0) + (item.action === 'add' ? item.minutes : -item.minutes);
  return totals;
}

async function onDutyList(shifts) {
  const entries = Object.entries(shifts || {});
  return Promise.all(entries.map(async ([userId, shift]) => {
    let member = null;
    try { member = await fetchGuildMember(userId); } catch { /* keep the ID visible if profile lookup is temporarily unavailable */ }
    const now = Date.now();
    const activeMs = Math.max(0, now - Number(shift.startedAt || now) - Number(shift.breakTotalMs || 0)
      - (shift.status === 'break' && shift.breakStartedAt ? now - Number(shift.breakStartedAt) : 0));
    return {
      userId,
      displayName: member?.nick || member?.user?.global_name || member?.user?.username || `Discord user ${userId}`,
      type: shift.type || 'Staff',
      status: shift.status === 'break' ? 'On break' : 'On duty',
      minutes: Math.floor(activeMs / 60000),
    };
  }));
}

async function requirePortalAccess(req, res) {
  const session = readSession(req);
  if (!session) {
    json(res, 401, { error: 'Sign in with Discord to continue.' });
    return null;
  }
  const odcRoleIds = configuredRoleIds('DISCORD_ODC_ROLE_ID', 'DISCORD_ODC_ROLE_IDS');
  if (!odcRoleIds.length) {
    json(res, 503, { error: 'The portal access role is not configured. Set DISCORD_ODC_ROLE_ID in .env.' });
    return null;
  }
  let member;
  try {
    member = await fetchGuildMember(session.user.id);
  } catch (error) {
    console.error('Staff portal member check failed:', error.message);
    json(res, 503, { error: 'Could not verify Discord server membership. Check the bot token and guild configuration.' });
    return null;
  }
  if (!member) {
    json(res, 403, { error: 'Join the Discord server to access the staff portal.' });
    return null;
  }
  const roles = member.roles || [];
  if (!odcRoleIds.some((id) => roles.includes(id))) {
    json(res, 403, { error: 'You need the ODC role to access the staff portal.' });
    return null;
  }
  const foundershipRoles = configuredRoleIds('DISCORD_FOUNDERSHIP_ROLE_IDS', 'DISCORD_FOUNDERSHIP_ROLE_ID');
  const managementRoles = configuredRoleIds('DISCORD_MANAGEMENT_ADMIN_ROLE_ID', 'DISCORD_MANAGEMENT_ROLE_IDS');
  return {
    session,
    user: session.user,
    roles,
    isFoundership: foundershipRoles.some((id) => roles.includes(id)),
    isManagement: managementRoles.some((id) => roles.includes(id)),
  };
}

function readJsonBody(req, maxBytes = 12000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > maxBytes) {
        reject(new Error('Request body is too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Request body must be valid JSON.')); }
    });
    req.on('error', reject);
  });
}

function readSession(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token) return null;
  const separator = token.lastIndexOf('.');
  if (separator < 1) return null;
  const id = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expected = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(id).digest('base64url');
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) return null;
  const savedSession = store.getSession(digest(id));
  const session = sessions.get(id) || (savedSession ? {
    user: { id: savedSession.id, username: savedSession.username, global_name: savedSession.global_name, avatar: savedSession.avatar },
    expiresAt: savedSession.expires_at,
  } : null);
  if (!session || session.expiresAt <= Date.now()) {
    sessions.delete(id);
    return null;
  }
  return { id, ...session };
}

function startWebAuth(client) {
  loadEnvFile();
  const required = ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_REDIRECT_URI', 'SESSION_SECRET'];
  const missing = required.filter((key) => !process.env[key] || process.env[key].includes('replace-with'));
  if (missing.length) {
    console.error(`Web sign-in disabled; configure these .env values: ${missing.join(', ')}`);
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/auth/discord') {
      const state = crypto.randomBytes(32).toString('hex');
      const requestedReturn = url.searchParams.get('returnTo') || '/';
      const returnTo = requestedReturn.startsWith('/') && !requestedReturn.startsWith('//') && !requestedReturn.includes('://') ? requestedReturn : '/';
      store.saveOAuthState(digest(state), returnTo, Date.now() + 10 * 60 * 1000);
      const authorize = new URL('https://discord.com/oauth2/authorize');
      authorize.search = new URLSearchParams({
        response_type: 'code',
        client_id: process.env.DISCORD_CLIENT_ID,
        scope: 'identify',
        redirect_uri: process.env.DISCORD_REDIRECT_URI,
        state,
      }).toString();
      res.writeHead(302, {
        Location: authorize.toString(),
        'Set-Cookie': `${OAUTH_STATE_COOKIE}=${state}; ${cookieOptions(req, 600)}`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/auth/discord/callback') {
      const queryState = url.searchParams.get('state') || '';
      const cookieState = parseCookies(req.headers.cookie)[OAUTH_STATE_COOKIE] || '';
      const stateMatches = queryState.length === cookieState.length && queryState.length > 0
        && crypto.timingSafeEqual(Buffer.from(queryState), Buffer.from(cookieState));
      res.setHeader('Set-Cookie', `${OAUTH_STATE_COOKIE}=; ${cookieOptions(req, 0)}`);
      if (!stateMatches) return json(res, 400, { error: 'Discord sign-in could not be verified. Please try again.' });
      if (url.searchParams.get('error')) return json(res, 401, { error: 'Discord sign-in was cancelled or denied.' });
      const code = url.searchParams.get('code');
      if (!code) return json(res, 400, { error: 'Discord did not return a sign-in code.' });
      const issuer = url.searchParams.get('iss');
      if (issuer && issuer !== 'https://discord.com') return json(res, 400, { error: 'Unexpected sign-in issuer.' });

      try {
        const tokenResponse = await fetch('https://discord.com/api/v10/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: process.env.DISCORD_REDIRECT_URI,
            client_id: process.env.DISCORD_CLIENT_ID,
            client_secret: process.env.DISCORD_CLIENT_SECRET,
          }),
        });
        if (!tokenResponse.ok) throw new Error('Discord token exchange failed. Check your OAuth credentials and callback URL.');
        const token = await tokenResponse.json();
        const userResponse = await fetch('https://discord.com/api/v10/users/@me', {
          headers: { Authorization: `Bearer ${token.access_token}` },
        });
        if (!userResponse.ok) throw new Error('Could not retrieve the Discord profile.');
        const user = safeUser(await userResponse.json());
        const id = crypto.randomBytes(32).toString('base64url');
        const expiresAt = Date.now() + SESSION_LIFETIME_MS;
        sessions.set(id, { user, expiresAt });
        store.saveSession(digest(id), user, expiresAt);
        const signature = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(id).digest('base64url');
        const returnTo = store.consumeOAuthState(digest(queryState)) || '/';
        res.writeHead(302, {
          Location: returnTo,
          'Set-Cookie': `${COOKIE_NAME}=${id}.${signature}; ${cookieOptions(req, SESSION_LIFETIME_MS / 1000)}`,
          'Cache-Control': 'no-store',
        });
        res.end();
      } catch (error) {
        console.error('Discord sign-in failed:', error.message);
        json(res, 502, { error: 'Discord sign-in failed. Check the OAuth app callback URL and server configuration.' });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/session') {
      const session = readSession(req);
      return json(res, 200, session ? { authenticated: true, user: session.user } : { authenticated: false });
    }

    if (url.pathname.startsWith('/api/portal/')) {
      const session = readSession(req);
      if (!session) return json(res, 401, { error: 'Sign in with Discord to continue.' });
      return portalApi.handleRequest(req, res, url, session.user, client);
    }

    if (req.method === 'GET' && url.pathname === '/staff-portal') {
      try {
        const html = fs.readFileSync(path.join(ROOT, 'staff-portal.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
      } catch { json(res, 500, { error: 'Staff portal page could not be loaded.' }); }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/assets/logo.png') {
      try {
        const logo = fs.readFileSync(path.join(ROOT, 'public', 'logo.png'));
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
        res.end(logo);
      } catch { json(res, 404, { error: 'Logo not found.' }); }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/assets/nj-logo-once.gif') {
      try {
        const logo = fs.readFileSync(path.join(ROOT, 'public', 'nj-logo-once.gif'));
        res.writeHead(200, { 'Content-Type': 'image/gif', 'Cache-Control': 'public, max-age=86400' });
        res.end(logo);
      } catch { json(res, 404, { error: 'Animated NJ logo not found.' }); }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/assets/nj-logo-transparent-sheet.png') {
      try {
        const logo = fs.readFileSync(path.join(ROOT, 'public', 'nj-logo-transparent-sheet.png'));
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
        res.end(logo);
      } catch { json(res, 404, { error: 'Transparent NJ logo not found.' }); }
      return;
    }

    if (url.pathname.startsWith('/api/staff/')) {
      const access = await requirePortalAccess(req, res);
      if (!access) return;

      if (req.method === 'GET' && url.pathname === '/api/staff/overview') {
        const shifts = loadActiveShifts();
        const onDuty = await onDutyList(shifts);
        const canManageTime = access.isFoundership || access.isManagement;
        const data = readPortalData();
        const history = loadShiftHistory();
        const totals = trackedShiftTotals(history, data.timeAdjustments, shifts);
        const visibleHistory = canManageTime ? history.slice(0, 100) : history.filter((item) => item.userId === access.user.id).slice(0, 100);
        const visibleTotals = canManageTime ? totals : { [access.user.id]: totals[access.user.id] || 0 };
        const names = {};
        for (const item of history) if (item.displayName) names[item.userId] = item.displayName;
        for (const item of data.timeAdjustments) if (item.targetName) names[item.targetUserId] = item.targetName;
        for (const item of onDuty) names[item.userId] = item.displayName;
        return json(res, 200, {
          user: access.user,
          onDuty,
          canManageTime,
          canDraftActions: true,
          isFoundership: access.isFoundership,
          isManagement: access.isManagement,
          timeTotals: Object.entries(visibleTotals).map(([userId, minutes]) => ({ userId, displayName: names[userId] || `Discord user ${userId}`, minutes })),
          shiftHistory: visibleHistory,
          timeAdjustments: canManageTime ? data.timeAdjustments.slice(0, 50) : [],
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/staff/shifts') {
        return json(res, 200, { onDuty: await onDutyList(loadActiveShifts()) });
      }

      if (req.method === 'GET' && url.pathname === '/api/staff/time-adjustments') {
        if (!access.isFoundership && !access.isManagement) return json(res, 403, { error: 'Foundership or Management role required.' });
        return json(res, 200, { timeAdjustments: readPortalData().timeAdjustments.slice(0, 100) });
      }

      if (req.method === 'GET' && url.pathname === '/api/staff/shift-history') {
        const history = loadShiftHistory();
        const visible = access.isFoundership || access.isManagement
          ? history.slice(0, 200)
          : history.filter((item) => item.userId === access.user.id).slice(0, 100);
        return json(res, 200, { shiftHistory: visible });
      }

      if (req.method === 'POST' && url.pathname === '/api/staff/time-adjustments') {
        if (!access.isFoundership && !access.isManagement) return json(res, 403, { error: 'Foundership or Management role required.' });
        let input;
        try { input = await readJsonBody(req); } catch (error) { return json(res, 400, { error: error.message }); }
        const action = input.action;
        const targetUserId = String(input.targetUserId || '').trim();
        const minutes = Number(input.minutes);
        const reason = String(input.reason || '').trim();
        if (!['add', 'delete'].includes(action)) return json(res, 400, { error: 'Choose add or delete time.' });
        if (!/^\d{17,20}$/.test(targetUserId)) return json(res, 400, { error: 'Enter a valid Discord user ID.' });
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) return json(res, 400, { error: 'Minutes must be between 1 and 10080.' });
        if (reason.length < 3 || reason.length > 300) return json(res, 400, { error: 'Enter a reason between 3 and 300 characters.' });
        let targetMember;
        try { targetMember = await fetchGuildMember(targetUserId); } catch (error) {
          console.error('Time adjustment target check failed:', error.message);
          return json(res, 503, { error: 'Could not verify the selected staff member.' });
        }
        if (!targetMember) return json(res, 404, { error: 'That user is not a member of the configured Discord server.' });
        const data = readPortalData();
        if (action === 'delete') {
          const currentMinutes = trackedShiftTotals(loadShiftHistory(), data.timeAdjustments, loadActiveShifts())[targetUserId] || 0;
          if (minutes > currentMinutes) return json(res, 400, { error: `Only ${currentMinutes} tracked minutes are available to remove.` });
        }
        const record = {
          id: crypto.randomUUID(),
          action,
          targetUserId,
          targetName: targetMember.nick || targetMember.user?.global_name || targetMember.user?.username || targetUserId,
          minutes,
          reason,
          actorUserId: access.user.id,
          actorName: access.user.global_name || access.user.username,
          createdAt: new Date().toISOString(),
        };
        data.timeAdjustments.unshift(record);
        savePortalData(data);
        return json(res, 201, { adjustment: record });
      }

      return json(res, 404, { error: 'Not found.' });
    }

    if (req.method === 'POST' && url.pathname === '/auth/logout') {
      const session = readSession(req);
      if (session) { sessions.delete(session.id); store.deleteSession(digest(session.id)); }
      res.writeHead(303, { Location: '/', 'Set-Cookie': `${COOKIE_NAME}=; ${cookieOptions(req, 0)}`, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      try {
        const html = fs.readFileSync(path.join(ROOT, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
      } catch {
        json(res, 500, { error: 'Website file could not be loaded.' });
      }
      return;
    }

    json(res, 404, { error: 'Not found.' });
  });

  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => console.log(`Website and Discord sign-in listening on port ${port}.`));
  server.on('error', (error) => console.error('Website server error:', error.message));
  portalApi.startQuotaScheduler(client);
  return server;
}

module.exports = { startWebAuth };
