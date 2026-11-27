const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./database.js');

const PORTAL_ROOT_USER_ID = process.env.PORTAL_SUPERUSER_ID || '1429130117023662222';
const HR_ROLE_ID = process.env.DISCORD_HR_ROLE_ID || '1575187060623544500';
const ROLE_WORDS = /staff|moderator|\bmod\b|admin|management|director|internal affairs|\bia\b|higher|high rank|founder|foundership|human resources|\bhr\b/i;
const QUOTAS = { staff: 150, moderator: 150, admin: 120, management: 90, ia: 90, higher: 60, director: 0, founder: 0 };
const ROLE_LEVELS = { staff: 40, moderator: 50, higher: 60, ia: 62, admin: 65, management: 75, director: 85, founder: 90 };
const activeShiftsPath = path.join(__dirname, 'data', 'shifts.json');
let cachedMembers = null;
let cachedMembersUntil = 0;

const send = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};

async function readBody(req, maxBytes = 40000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > maxBytes) {
        reject(new Error('Request is too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Send valid JSON.')); }
    });
    req.on('error', reject);
  });
}

function roleNames(member) { return member.roles.cache.filter((role) => role.id !== member.guild.id).map((role) => role.name); }
function rankInfo(member, userId) {
  if (userId === PORTAL_ROOT_USER_ID) return { rank: 'System administrator', level: 100, category: 'founder', quota: 0, isRoot: true };
  const roles = member.roles.cache.filter((role) => role.id !== member.guild.id);
  const names = roles.map((role) => role.name.toLowerCase());
  const has = (pattern) => names.some((name) => pattern.test(name));
  let category = 'guest';
  if (has(/founder|foundership/)) category = 'founder';
  else if (has(/director/)) category = 'director';
  else if (has(/management/)) category = 'management';
  else if (roles.has(HR_ROLE_ID) || has(/internal affairs|\bia\b/)) category = 'ia';
  else if (has(/higher|high rank|senior high/)) category = 'higher';
  else if (has(/\badmin\b|administrator/)) category = 'admin';
  else if (has(/moderator|\bmod\b/)) category = 'moderator';
  else if (has(/staff/)) category = 'staff';
  const ranks = {
    founder: ['Foundership', 90], director: ['Director', 85], management: ['Management', 75], admin: ['Admin', 65],
    ia: ['Internal Affairs', 62], higher: ['Higher rank', 60], moderator: ['Moderator', 50], staff: ['Staff', 40], guest: ['Member', 0],
  };
  const [rank, level] = ranks[category];
  return { rank, level, category, quota: QUOTAS[category] ?? 0, isRoot: false };
}

function roleLevel(name) {
  const value = String(name).toLowerCase();
  if (/founder|foundership/.test(value)) return ROLE_LEVELS.founder;
  if (/director/.test(value)) return ROLE_LEVELS.director;
  if (/management/.test(value)) return ROLE_LEVELS.management;
  if (/internal affairs|\bia\b/.test(value)) return ROLE_LEVELS.ia;
  if (/higher|high rank|senior high/.test(value)) return ROLE_LEVELS.higher;
  if (/\badmin\b|administrator/.test(value)) return ROLE_LEVELS.admin;
  if (/moderator|\bmod\b/.test(value)) return ROLE_LEVELS.moderator;
  if (/staff/.test(value)) return ROLE_LEVELS.staff;
  return 0;
}

function staffRole(member) {
  if (member.id === PORTAL_ROOT_USER_ID) return ['portal-superuser'];
  return member.roles.cache.filter((role) => role.id !== member.guild.id && ROLE_WORDS.test(role.name)).map((role) => role.id);
}

function isDepartmentLeader(context, departmentId) {
  if (context.isManager) return true;
  const department = store.departments().find((item) => item.id === departmentId);
  return Boolean(department?.role_id && context.roleIds.includes(department.role_id));
}

async function guildFor(client) {
  const config = require('./config.js');
  const guildId = process.env.DISCORD_GUILD_ID || config.GUILD_ID;
  if (!client.isReady()) await new Promise((resolve) => client.once('ready', resolve));
  if (guildId && client.guilds.cache.has(guildId)) return client.guilds.cache.get(guildId);
  if (!guildId && client.guilds.cache.size === 1) return client.guilds.cache.first();
  if (!guildId) {
    const error = new Error('Set DISCORD_GUILD_ID in .env to the ID of the Discord server where the bot is installed.');
    error.status = 503;
    throw error;
  }
  try {
    return await client.guilds.fetch(guildId);
  } catch (cause) {
    if (cause.code === 10004 && client.guilds.cache.size === 1) {
      console.warn('[staff portal] Configured Discord server was not found; using the bot’s only connected server. Update DISCORD_GUILD_ID.');
      return client.guilds.cache.first();
    }
    if (cause.code === 10004) {
      const error = new Error(`Configured Discord server was not found. The bot is connected to ${client.guilds.cache.size} server(s); update DISCORD_GUILD_ID in .env.`);
      error.status = 503;
      throw error;
    }
    throw cause;
  }
}

async function findMember(client, userId) {
  const guild = await guildFor(client);
  try { return await guild.members.fetch(userId); } catch (error) {
    if (error.code === 10007 || error.status === 404) return null;
    throw error;
  }
}

async function allMembers(client) {
  const now = Date.now();
  if (cachedMembers && cachedMembersUntil > now) return cachedMembers;
  const guild = await guildFor(client);
  const members = await guild.members.fetch();
  cachedMembers = [...members.values()];
  cachedMembersUntil = now + 15000;
  return cachedMembers;
}

async function authorize(client, user) {
  const member = await findMember(client, user.id);
  if (!member) return { error: 'Join the New Jersey State Roleplay Discord server to use the staff portal.', status: 403 };
  const rank = rankInfo(member, user.id);
  if (rank.category === 'guest' && !rank.isRoot) return { error: 'Your Discord account does not have a staff role for this portal.', status: 403 };
  const names = roleNames(member);
  const hasHR = member.roles.cache.has(HR_ROLE_ID);
  const departmentIds = store.departments().filter((department) => department.role_id && member.roles.cache.has(department.role_id)).map((department) => department.id);
  if (names.some((roleName) => /administration/i.test(roleName))) departmentIds.push('administration');
  if (names.some((roleName) => /moderation|moderator|\bmod\b/i.test(roleName))) departmentIds.push('moderation');
  if (hasHR || names.some((roleName) => /human resources|\bhr\b/i.test(roleName))) departmentIds.push('hr');
  const isManager = rank.isRoot || ['founder', 'director', 'management'].includes(rank.category);
  const context = {
    user,
    member,
    roles: names,
    roleIds: [...member.roles.cache.keys()],
    rank,
    departmentIds: [...new Set(departmentIds)],
    isHR: hasHR || names.some((name) => /human resources|\bhr\b/i.test(name)),
    isManager,
    isFounder: rank.category === 'founder' || rank.isRoot,
    canManageStaff: isManager,
    canReviewApps: isManager || hasHR || ['admin', 'higher', 'ia'].includes(rank.category),
    canModerate: isManager || ['admin', 'higher', 'ia', 'moderator'].includes(rank.category),
    canManageTime: isManager,
    canManageSettings: isManager,
  };
  context.permissions = Object.fromEntries([
    'staff', 'applications', 'moderation', 'sessions', 'reports', 'chat', 'departments', 'settings', 'manageTime', 'assistant', 'assistantLogs',
  ].map((key) => [key, permissionFor(context, key)]));
  return context;
}

function permissionFor(context, area) {
  const category = context.rank.category;
  if (context.rank.isRoot) return true;
  if (area === 'assistant') return context.rank.level >= ROLE_LEVELS.admin;
  if (area === 'assistantLogs') return ['director', 'founder'].includes(category);
  if (area === 'staff' || area === 'departments' || area === 'settings') return context.isManager || context.isHR;
  if (area === 'applications') return context.canReviewApps;
  if (area === 'moderation') return context.canModerate;
  if (area === 'sessions') return ['founder', 'director', 'management', 'admin', 'higher', 'ia'].includes(category);
  if (area === 'reports') return ['founder', 'director', 'management', 'admin', 'higher', 'ia'].includes(category);
  if (area === 'chat') return true;
  if (area === 'manageTime') return context.canManageTime;
  return false;
}

function isManagerRecordKind(kind) {
  return ['announcement', 'staff_note', 'department', 'site_setting', 'quota_infraction', 'promotion_candidate'].includes(kind);
}

function canCreateRecord(context, kind, input = {}) {
  if (isManagerRecordKind(kind)) return context.isManager || (kind === 'staff_note' && context.isHR);
  if (kind === 'application') return true;
  if (kind === 'profile') return input.ownerId === context.user.id;
  if (kind === 'moderation') return context.canModerate;
  if (kind === 'training_session') return permissionFor(context, 'sessions');
  if (kind === 'attendance') return permissionFor(context, 'sessions');
  if (kind === 'report') return true;
  if (kind === 'message') return context.departmentIds.includes(input.departmentId);
  return false;
}

function canViewRecord(context, record) {
  if (context.isFounder) return true;
  if (record.kind === 'report') {
    return permissionFor(context, 'reports') || record.owner_id === context.user.id
      || record.assigned_to === context.user.id;
  }
  if (record.kind === 'staff_note') return context.isManager || context.isHR || record.subject_id === context.user.id;
  if (record.kind === 'message') return context.departmentIds.includes(record.department_id);
  if (record.kind === 'application') return context.canReviewApps || record.owner_id === context.user.id;
  if (record.kind === 'profile') return context.canManageStaff || context.isHR || record.subject_id === context.user.id;
  if (record.kind === 'moderation') return context.canModerate || record.subject_id === context.user.id;
  if (record.kind === 'attendance') return context.permissions.sessions || record.owner_id === context.user.id;
  if (record.kind === 'announcement') return true;
  if (record.kind === 'training_session') return context.rank.level > 0;
  if (['department', 'site_setting', 'quota_infraction', 'promotion_candidate'].includes(record.kind)) return context.isManager;
  return false;
}

function canEditRecord(context, record) {
  if (context.isFounder) return true;
  if (record.kind === 'application') return context.canReviewApps;
  if (record.kind === 'profile') return context.canManageStaff || context.isHR || record.subject_id === context.user.id;
  if (record.kind === 'report') return permissionFor(context, 'reports') || record.assigned_to === context.user.id;
  if (record.kind === 'moderation') return context.canModerate;
  if (record.kind === 'training_session') return permissionFor(context, 'sessions');
  if (record.kind === 'message') return record.owner_id === context.user.id && context.departmentIds.includes(record.department_id);
  if (record.kind === 'staff_note') return context.isManager || context.isHR;
  if (isManagerRecordKind(record.kind)) return context.isManager || (record.kind === 'staff_note' && context.isHR);
  return false;
}

function canDeleteRecord(context, record) {
  if (context.isFounder) return true;
  if (record.kind === 'message') return record.owner_id === context.user.id;
  if (record.kind === 'application') return record.owner_id === context.user.id && record.status === 'submitted';
  return false;
}

function activityDetail(context, record, action) {
  store.logActivity(context.user.id, action, record?.subject_id || record?.id || null, record?.title || record?.kind || 'Portal update');
}

function getActiveShifts() {
  try { return JSON.parse(fs.readFileSync(activeShiftsPath, 'utf8')); } catch { return {}; }
}

function quotaWeek() {
  const monday = new Date();
  monday.setUTCHours(0, 0, 0, 0);
  const day = (monday.getUTCDay() + 6) % 7;
  monday.setUTCDate(monday.getUTCDate() - day - 7);
  const end = new Date(monday); end.setUTCDate(end.getUTCDate() + 7);
  return { key: monday.toISOString().slice(0, 10), start: monday.getTime(), end: end.getTime() };
}

async function runWeeklyQuotaCheck(client) {
  const week = quotaWeek();
  if (store.quotaRunExists(week.key)) return;
  const guildMembers = await allMembers(client);
  const results = [];
  const existingInfractions = new Set(store.listRecords('quota_infraction', 1000).filter((item) => item.data?.week === week.key).map((item) => item.subject_id));
  const existingCandidates = new Set(store.listRecords('promotion_candidate', 1000).filter((item) => item.data?.week === week.key).map((item) => item.subject_id));
  for (const member of guildMembers) {
    const rank = rankInfo(member, member.id);
    if (rank.category === 'guest' || !rank.quota) continue;
    const minutes = Math.max(0, store.weeklyShiftMinutes(member.id, week.start, week.end));
    const result = { userId: member.id, name: member.displayName, category: rank.category, requiredMinutes: rank.quota, minutes, met: minutes >= rank.quota };
    results.push(result);
    if (!result.met && !existingInfractions.has(member.id)) {
      store.createRecord({ kind: 'quota_infraction', ownerId: member.id, subjectId: member.id, title: 'Weekly shift quota missed', status: 'pending_review', data: { week: week.key, minutes, requiredMinutes: rank.quota }, createdBy: 'system' });
    } else if (result.met && !existingCandidates.has(member.id)) {
      store.createRecord({ kind: 'promotion_candidate', ownerId: member.id, subjectId: member.id, title: 'Weekly quota met', status: 'pending_review', data: { week: week.key, minutes, requiredMinutes: rank.quota }, createdBy: 'system' });
    }
  }
  store.finishQuotaRun(week.key, results);
  store.logActivity('system', 'weekly_quota_check', null, `Checked ${results.length} staff accounts for week ${week.key}.`);
}

function emptyOk(res) { send(res, 200, { ok: true }); }

async function handleRequest(req, res, url, user, client) {
  if (!url.pathname.startsWith('/api/portal/')) return false;
  try {
    const context = await authorize(client, user);
    if (context.error) { send(res, context.status, { error: context.error }); return true; }
    const pathParts = url.pathname.replace(/^\/api\/portal\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    const resource = pathParts[0];
    const id = pathParts[1];

    if (resource === 'assistant' && id === 'logs' && req.method === 'GET') {
      if (!permissionFor(context, 'assistantLogs')) return send(res, 403, { error: 'The Director and Foundership log is private.' });
      const logs = store.listRecords('assistant_log', 100).map((record) => ({ ...record, authorName: record.data?.authorName || record.owner_id }));
      return send(res, 200, { logs });
    }

    if (resource === 'assistant' && !id && req.method === 'POST') {
      if (!permissionFor(context, 'assistant')) return send(res, 403, { error: 'Ask our bot is available to Admin and higher ranks.' });
      const input = await readBody(req, 2000);
      const command = String(input.command || '').trim().replace(/\s+/g, ' ').slice(0, 300);
      if (!command) return send(res, 400, { error: 'Enter a command. Type help to see options.' });
      let response;
      const normalized = command.toLowerCase();
      if (['help', '/help', '?'].includes(normalized)) {
        response = 'Commands: help, status, on duty, staff count, my quota. Admin and higher can schedule training with: training <title> | <start date/time> | <location>. Management, Director, and Foundership can also use: announce <message>. These are portal commands; arbitrary Discord or computer commands are not accepted.';
      } else if (['status', '/status'].includes(normalized)) {
        response = `Discord account: ${context.member.displayName}. Rank detected: ${context.rank.rank}. Weekly quota: ${context.rank.quota ? `${Math.floor(context.rank.quota / 60)}h ${context.rank.quota % 60}m` : '0m'}.`;
      } else if (['on duty', '/on-duty'].includes(normalized)) {
        const active = getActiveShifts();
        const entries = Object.entries(active);
        response = entries.length ? `There are ${entries.length} staff currently on duty: ${entries.slice(0, 12).map(([id, shift]) => `${shift.displayName || id} (${shift.status || 'active'})`).join(', ')}.` : 'Nobody is currently on duty.';
      } else if (['staff count', '/staff-count'].includes(normalized)) {
        const members = await allMembers(client);
        response = `There are ${members.filter((member) => staffRole(member).length).length} staff accounts in the Discord server.`;
      } else if (['my quota', '/my-quota'].includes(normalized)) {
        const week = quotaWeek();
        const earned = Math.max(0, store.weeklyShiftMinutes(user.id, week.start, week.end));
        response = `This week you have ${Math.floor(earned / 60)}h ${earned % 60}m logged, with a target of ${context.rank.quota ? `${Math.floor(context.rank.quota / 60)}h ${context.rank.quota % 60}m` : '0m'}.`;
      } else if (normalized.startsWith('training ')) {
        if (!permissionFor(context, 'sessions')) return send(res, 403, { error: 'Your rank cannot schedule training sessions.' });
        const [title, startsAt, location] = command.slice(9).split('|').map((part) => part.trim());
        const date = new Date(startsAt || '');
        if (!title || !Number.isFinite(date.getTime()) || !location) return send(res, 400, { error: 'Use: training <title> | <date and time> | <location>.' });
        if (date.getTime() < Date.now()) return send(res, 400, { error: 'Choose a future training time.' });
        const created = store.createRecord({ kind: 'training_session', title: title.slice(0, 120), data: { startsAt: date.toISOString(), location: location.slice(0, 120), notes: 'Scheduled through Ask our bot.' }, createdBy: user.id });
        activityDetail(context, created, 'training_session_created_by_assistant');
        response = `Training session “${created.title}” scheduled for ${date.toLocaleString()} at ${location.slice(0, 120)}.`;
      } else if (normalized.startsWith('announce ')) {
        if (!context.isManager) return send(res, 403, { error: 'Only Management, Director, and Foundership can publish announcements.' });
        const body = command.slice(command.indexOf(' ') + 1).trim().slice(0, 1000);
        if (!body) return send(res, 400, { error: 'Add announcement text after announce.' });
        const created = store.createRecord({ kind: 'announcement', title: 'Staff announcement', data: { body }, createdBy: user.id });
        activityDetail(context, created, 'announcement_created_by_assistant');
        response = 'Announcement saved to the staff portal. It is visible on the staff dashboard.';
      } else {
        response = 'I do not recognize that portal command. Type help to see the available commands.';
      }
      store.createRecord({ kind: 'assistant_log', ownerId: user.id, subjectId: user.id, title: command, status: 'completed', data: { command, response, authorName: context.member.displayName, rank: context.rank.rank }, createdBy: user.id });
      return send(res, 200, { response });
    }

    if (resource === 'evidence' && id && req.method === 'GET') {
      const file = store.getEvidence(id);
      if (!file) return send(res, 404, { error: 'Evidence file not found.' });
      const record = store.getRecord(file.record_id);
      if (!record || !canViewRecord(context, record)) return send(res, 403, { error: 'You cannot view this evidence.' });
      res.writeHead(200, {
        'Content-Type': file.mime_type,
        'Content-Length': file.bytes.length,
        'Content-Disposition': `attachment; filename="${file.original_name.replace(/["\\\r\n]/g, '_')}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      });
      res.end(Buffer.from(file.bytes));
      return true;
    }

    if (resource === 'evidence' && req.method === 'POST') {
      let input;
      try { input = await readBody(req, 7_000_000); } catch (error) { return send(res, 400, { error: error.message }); }
      const record = store.getRecord(String(input.recordId || ''));
      if (!record || !(canEditRecord(context, record) || record.owner_id === user.id)) return send(res, 403, { error: 'You cannot attach evidence to this record.' });
      const allowedTypes = new Set(['image/jpeg', 'image/png', 'application/pdf', 'text/plain']);
      if (!allowedTypes.has(input.mimeType)) return send(res, 400, { error: 'Use a JPG, PNG, PDF, or text file.' });
      const originalName = path.basename(String(input.fileName || 'evidence')).slice(0, 120);
      let bytes;
      try { bytes = Buffer.from(String(input.dataBase64 || ''), 'base64'); } catch { return send(res, 400, { error: 'The evidence file could not be read.' }); }
      if (!bytes.length || bytes.length > 5 * 1024 * 1024) return send(res, 400, { error: 'Evidence must be smaller than 5 MB.' });
      const file = store.saveEvidence({ recordId: record.id, uploadedBy: user.id, originalName, mimeType: input.mimeType, bytes });
      store.logActivity(user.id, 'evidence_uploaded', record.id, originalName);
      return send(res, 201, { file });
    }

    if (resource === 'bootstrap' && req.method === 'GET') {
      const members = await allMembers(client);
      const staff = members.filter((member) => staffRole(member).length > 0);
      const names = new Map(members.map((member) => [member.id, member.displayName]));
      const active = getActiveShifts();
      const pendingApps = store.listRecords('application').filter((record) => record.status === 'submitted' || record.status === 'pending').length;
      return send(res, 200, {
        user: { id: user.id, username: user.username, displayName: context.member.displayName, avatar: user.avatar },
        rank: context.rank.rank, quotaMinutes: context.rank.quota, roles: context.roles, permissions: context.permissions,
        departments: context.departmentIds, totals: { staff: staff.length, onDuty: Object.keys(active).length, pendingApplications: pendingApps },
        recentActivity: store.recentActivity(15).map((item) => ({ ...item, actor_name: names.get(item.actor_id) || item.actor_id })), announcements: store.listRecords('announcement', 8),
        staffRoleOptions: context.member.guild.roles.cache.filter((role) => role.id !== context.member.guild.id && ROLE_WORDS.test(role.name)).map((role) => ({ id: role.id, name: role.name })),
        quotaRuns: context.canManageTime ? store.readQuotaRuns(8) : [],
      });
    }

    if (resource === 'profile' && req.method === 'GET') {
      const profile = store.listRecords('profile', 1000).find((record) => record.subject_id === user.id);
      return send(res, 200, { profile: profile?.data || {} });
    }
    if (resource === 'profile' && req.method === 'PATCH') {
      const input = await readBody(req);
      const current = store.listRecords('profile', 1000).find((record) => record.subject_id === user.id);
      const data = {
        robloxId: String(input.robloxId || current?.data?.robloxId || '').trim().slice(0, 32),
        displayName: String(input.displayName || current?.data?.displayName || '').trim().slice(0, 80),
        department: String(input.department || current?.data?.department || '').trim().slice(0, 40),
      };
      const profile = current
        ? store.updateRecord(current.id, { title: data.displayName || context.member.displayName, data }, user.id)
        : store.createRecord({ kind: 'profile', ownerId: user.id, subjectId: user.id, title: data.displayName || context.member.displayName, data, createdBy: user.id });
      store.logActivity(user.id, 'profile_updated', user.id, 'Staff profile updated');
      return send(res, 200, { profile: profile.data });
    }

    if (resource === 'erlc' && req.method === 'GET') {
      const config = require('./config.js');
      const apiKey = process.env.ERLC_API_KEY || process.env.DOCK_API_KEY || config.ERLC_SERVER_KEY || config.DOCK_API_KEY || '';
      if (!apiKey) return send(res, 503, { error: 'Set ERLC_API_KEY in .env to enable live ER:LC server data.' });
      const headers = { 'server-key': apiKey };
      const base = 'https://api.policeroleplay.community/v1/server';
      const responses = await Promise.all([
        fetch(base, { headers }), fetch(`${base}/queue`, { headers }), fetch(`${base}/staff`, { headers }),
      ]);
      if (responses.some((response) => !response.ok)) return send(res, 502, { error: 'ER:LC API rejected the key or is temporarily unavailable.' });
      const [server, queue, staff] = await Promise.all(responses.map((response) => response.json()));
      const staffCount = ['Admins', 'Mods', 'Helpers'].reduce((count, group) => count + Object.keys(staff?.[group] || {}).length, 0);
      return send(res, 200, { players: server.CurrentPlayers || 0, maxPlayers: server.MaxPlayers || 0, queue: Array.isArray(queue) ? queue.length : 0, gameStaff: staffCount, updatedAt: new Date().toISOString() });
    }

    if (resource === 'staff' && req.method === 'GET' && !id) {
      if (!permissionFor(context, 'staff')) return send(res, 403, { error: 'HR, Management, or Foundership access required.' });
      const query = (url.searchParams.get('q') || '').toLowerCase();
      const rankFilter = (url.searchParams.get('rank') || '').toLowerCase();
      const members = await allMembers(client);
      const profiles = new Map(store.listRecords('profile', 1000).map((item) => [item.subject_id, item]));
      const staff = members.filter((member) => {
        const roles = roleNames(member);
        if (!staffRole(member).length) return false;
        const profile = profiles.get(member.id);
        const haystack = [member.displayName, member.user.username, ...roles, profile?.data?.robloxId || ''].join(' ').toLowerCase();
        if (query && !haystack.includes(query)) return false;
        return !rankFilter || rankInfo(member, member.id).category === rankFilter;
      }).map((member) => ({
        id: member.id, username: member.user.username, displayName: member.displayName,
        roles: roleNames(member), roleIds: staffRole(member), rank: rankInfo(member, member.id),
        profile: profiles.get(member.id)?.data || {},
      }));
      return send(res, 200, { staff });
    }

    if (resource === 'staff' && id && pathParts[2] === 'role' && req.method === 'POST') {
      if (!context.canManageStaff) return send(res, 403, { error: 'Management or Foundership access required.' });
      const input = await readBody(req);
      if (!['add', 'remove'].includes(input.action) || typeof input.roleId !== 'string') return send(res, 400, { error: 'Choose a role and an add/remove action.' });
      const target = await findMember(client, id);
      if (!target) return send(res, 404, { error: 'Staff member was not found in the Discord server.' });
      const targetRank = rankInfo(target, target.id);
      if (!context.rank.isRoot && targetRank.level >= context.rank.level) return send(res, 403, { error: 'You cannot change roles for an equal or higher rank.' });
      const role = target.guild.roles.cache.get(input.roleId);
      if (!role || !ROLE_WORDS.test(role.name)) return send(res, 400, { error: 'Select a staff role from this server.' });
      if (!context.rank.isRoot && roleLevel(role.name) >= context.rank.level) return send(res, 403, { error: 'You cannot assign or remove an equal or higher rank role.' });
      if (input.action === 'add') await target.roles.add(role, `Staff portal update by ${context.user.id}`);
      else await target.roles.remove(role, `Staff portal update by ${context.user.id}`);
      cachedMembersUntil = 0;
      store.logActivity(context.user.id, input.action === 'add' ? 'staff_role_added' : 'staff_role_removed', id, role.name);
      return send(res, 200, { ok: true, message: `${role.name} ${input.action === 'add' ? 'assigned to' : 'removed from'} ${target.displayName}.` });
    }

    if (resource === 'staff' && id && pathParts[2] === 'status' && req.method === 'POST') {
      if (!context.canManageStaff) return send(res, 403, { error: 'Management or Foundership access required.' });
      const input = await readBody(req);
      if (!['active', 'suspended', 'terminated'].includes(input.status)) return send(res, 400, { error: 'Choose active, suspended, or terminated.' });
      const target = await findMember(client, id);
      if (!target) return send(res, 404, { error: 'Staff member was not found.' });
      const targetRank = rankInfo(target, target.id);
      if (!context.rank.isRoot && targetRank.level >= context.rank.level) return send(res, 403, { error: 'You cannot change an equal or higher rank.' });
      const current = store.listRecords('profile', 1000).find((record) => record.subject_id === id);
      const data = { ...(current?.data || {}), staffStatus: input.status, statusReason: String(input.reason || '').slice(0, 500) };
      if (input.status === 'suspended' || input.status === 'terminated') {
        const ids = staffRole(target);
        if (ids.length && !data.previousRoleIds?.length) data.previousRoleIds = ids;
        if (ids.length) await target.roles.remove(ids, `Staff ${input.status} through portal by ${context.user.id}`);
        cachedMembersUntil = 0;
      } else if (input.status === 'active' && data.previousRoleIds?.length) {
        const restorable = data.previousRoleIds.map((roleId) => target.guild.roles.cache.get(roleId)).filter((role) => role && (context.rank.isRoot || roleLevel(role.name) < context.rank.level));
        if (restorable.length) await target.roles.add(restorable, `Staff restored through portal by ${context.user.id}`);
        data.previousRoleIds = [];
        cachedMembersUntil = 0;
      }
      const profile = current
        ? store.updateRecord(current.id, { status: input.status, data }, context.user.id)
        : store.createRecord({ kind: 'profile', subjectId: id, title: target.displayName, status: input.status, data, createdBy: context.user.id });
      activityDetail(context, { ...profile, subject_id: id, title: `${input.status}: ${target.displayName}` }, `staff_${input.status}`);
      return send(res, 200, { ok: true, status: input.status });
    }

    if (resource === 'shifts' && req.method === 'GET') {
      const active = getActiveShifts();
      const members = await allMembers(client);
      const byId = new Map(members.map((member) => [member.id, member]));
      const onDuty = Object.entries(active).map(([staffId, shift]) => {
        const member = byId.get(staffId);
        const now = Date.now();
        const activeMs = Math.max(0, now - Number(shift.startedAt || now) - Number(shift.breakTotalMs || 0) - (shift.status === 'break' && shift.breakStartedAt ? now - Number(shift.breakStartedAt) : 0));
        return { userId: staffId, displayName: member?.displayName || staffId, shiftType: shift.type, status: shift.status || 'active', minutes: Math.floor(activeMs / 60000) };
      });
      const history = context.canManageTime ? store.shiftHistory(null, 200) : store.shiftHistory(user.id, 100);
      return send(res, 200, { onDuty, history, totals: [...store.shiftTotals()].map(([userId, minutes]) => ({ userId, minutes })) });
    }

    if (resource === 'shifts' && id === 'adjust' && req.method === 'POST') {
      if (!context.canManageTime) return send(res, 403, { error: 'Foundership or Management access required.' });
      const input = await readBody(req);
      const minutes = Number(input.minutes);
      const userId = String(input.userId || '');
      if (!/^\d{17,20}$/.test(userId) || !['add', 'delete'].includes(input.action) || !Number.isInteger(minutes) || minutes < 1 || minutes > 10080 || String(input.reason || '').trim().length < 3) return send(res, 400, { error: 'Enter a valid Discord ID, action, minutes, and reason.' });
      const target = await findMember(client, userId);
      if (!target || !staffRole(target).length) return send(res, 404, { error: 'Choose a staff member in this server.' });
      const totals = store.shiftTotals();
      const total = totals.get(userId) || 0;
      if (input.action === 'delete' && minutes > total) return send(res, 400, { error: `Only ${total} tracked minutes are available to remove.` });
      const adjustment = store.addTimeAdjustment({ userId, action: input.action, minutes, reason: String(input.reason).trim().slice(0, 500), actorId: user.id });
      store.logActivity(user.id, 'shift_time_adjusted', userId, `${input.action} ${minutes} minutes`);
      return send(res, 201, { adjustment, totalMinutes: total + (input.action === 'add' ? minutes : -minutes) });
    }

    if (resource === 'departments' && req.method === 'GET') {
      return send(res, 200, { departments: store.departments().map((department) => ({ ...department, canAccess: context.departmentIds.includes(department.id) || context.isManager })) });
    }
    if (resource === 'activity' && req.method === 'GET') {
      if (!context.isManager && !context.isHR) return send(res, 403, { error: 'HR, Management, or Foundership access required.' });
      return send(res, 200, { activity: store.recentActivity(200) });
    }
    if (resource === 'departments' && req.method === 'POST') {
      if (!context.isManager) return send(res, 403, { error: 'Management or Foundership access required.' });
      const input = await readBody(req);
      const name = String(input.name || '').trim();
      if (name.length < 2 || name.length > 40) return send(res, 400, { error: 'Department name must be 2–40 characters.' });
      const department = store.createDepartment(name, String(input.roleId || '').trim() || null);
      store.logActivity(user.id, 'department_created', department.id, department.name);
      return send(res, 201, { department });
    }
    if (resource === 'departments' && id && req.method === 'PATCH') {
      if (!isDepartmentLeader(context, id)) return send(res, 403, { error: 'Only that department’s leader or Management can update it.' });
      const input = await readBody(req);
      const department = store.updateDepartment(id, { name: input.name, roleId: input.roleId });
      if (!department) return send(res, 404, { error: 'Department not found.' });
      store.logActivity(user.id, 'department_updated', id, department.name);
      return send(res, 200, { department });
    }
    if (resource === 'departments' && id && req.method === 'DELETE') {
      if (!context.isFounder) return send(res, 403, { error: 'Foundership access required to remove departments.' });
      if (['administration', 'moderation', 'hr'].includes(id)) return send(res, 400, { error: 'Core departments cannot be removed.' });
      store.deleteDepartment(id);
      store.logActivity(user.id, 'department_deleted', id, 'Department removed');
      return emptyOk(res);
    }

    if (resource === 'records' && req.method === 'GET' && id) {
      if (!['announcement', 'staff_note', 'application', 'moderation', 'training_session', 'attendance', 'report', 'message', 'department', 'site_setting', 'quota_infraction', 'promotion_candidate', 'profile'].includes(id)) return send(res, 400, { error: 'Unknown portal area.' });
      let records = store.listRecords(id, 500).filter((record) => canViewRecord(context, record));
      if (id === 'message' && url.searchParams.get('department')) records = records.filter((record) => record.department_id === url.searchParams.get('department'));
      if (id === 'message') {
        const members = await allMembers(client);
        const names = new Map(members.map((member) => [member.id, member.displayName]));
        records = records.map((record) => ({ ...record, authorName: names.get(record.owner_id) || record.owner_id }));
      }
      if (id === 'profile' && !context.canManageStaff && !context.isHR) records = records.filter((record) => record.subject_id === user.id);
      if (['moderation', 'report'].includes(id)) records = records.map((record) => ({ ...record, evidence: store.listEvidence(record.id) }));
      return send(res, 200, { records });
    }

    if (resource === 'records' && !id && req.method === 'POST') {
      const input = await readBody(req);
      const kind = String(input.kind || '');
      if (!canCreateRecord(context, kind, { departmentId: input.departmentId, ownerId: user.id })) return send(res, 403, { error: 'Your rank cannot create this record.' });
      const title = String(input.title || '').trim().slice(0, 160);
      const data = input.data && typeof input.data === 'object' && !Array.isArray(input.data) ? input.data : {};
      const created = store.createRecord({
        kind, ownerId: user.id, subjectId: String(input.subjectId || '').trim() || null,
        departmentId: String(input.departmentId || '').trim() || null,
        assignedTo: String(input.assignedTo || '').trim() || null,
        title: title || kind.replaceAll('_', ' '), status: kind === 'application' ? 'submitted' : (input.status || 'open'),
        data, createdBy: user.id,
      });
      activityDetail(context, created, `${kind}_created`);
      return send(res, 201, { record: created });
    }

    if (resource === 'records' && id && req.method === 'PATCH') {
      const current = store.getRecord(id);
      if (!current || !canEditRecord(context, current)) return send(res, current ? 403 : 404, { error: current ? 'You cannot update this record.' : 'Record not found.' });
      const input = await readBody(req);
      const updated = store.updateRecord(id, {
        title: input.title, status: input.status, ownerId: input.ownerId,
        subjectId: input.subjectId, departmentId: input.departmentId,
        assignedTo: input.assignedTo,
        data: input.data && typeof input.data === 'object' ? { ...current.data, ...input.data } : current.data,
      }, user.id);
      activityDetail(context, updated, `${current.kind}_updated`);
      return send(res, 200, { record: updated });
    }

    if (resource === 'records' && id && req.method === 'DELETE') {
      const current = store.getRecord(id);
      if (!current || !canDeleteRecord(context, current)) return send(res, current ? 403 : 404, { error: current ? 'You cannot delete this record.' : 'Record not found.' });
      store.deleteRecord(id);
      store.logActivity(user.id, `${current.kind}_deleted`, current.subject_id || id, current.title);
      return emptyOk(res);
    }

    return send(res, 404, { error: 'Portal API route not found.' });
  } catch (error) {
    if (error.status === 403) return send(res, 403, { error: 'Access denied.' });
    if (error.status === 503) return send(res, 503, { error: error.message });
    console.error('[staff portal API]', error.message);
    return send(res, 500, { error: 'The portal could not complete that request.' });
  }
}

function startQuotaScheduler(client) {
  const run = () => runWeeklyQuotaCheck(client).catch((error) => console.error('[weekly quota]', error.message));
  client.once('ready', run);
  const timer = setInterval(run, 6 * 60 * 60 * 1000);
  timer.unref();
}

module.exports = { handleRequest, authorize, guildFor, startQuotaScheduler, runWeeklyQuotaCheck, rankInfo, QUOTAS, ROLE_WORDS };
