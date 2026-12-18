import express from 'express';
import multer from 'multer';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import * as tar from 'tar';
import helmet from 'helmet';
import { ARCHIVE_SKIP_NAMES, PushError, buildManifest, verifyRestoredWorkspace, performPush, planPull, lastKnownCommit } from './lib/push-core.js';
import { AppError, errorResponse, createOriginPolicy, parseTrustProxy, parseBranch, parseRepoId, assertRepoName, parseOptionalString, parseCommitMessage, parseEnum, parseProjectId, tokenCanDeleteRepos, createJobGate, jobSlot, runJob, limiter, envInt } from './lib/security.js';
import { createGitRunner, withGitAuth, gitAuthEnv, checkGitCredentials } from './lib/git.js';
import { parseEditorPath, listEditorDirectory, readEditorFile, parseFileEdit, writeEditorFile } from './lib/project-files.js';
import { remoteRefUrl, remoteMatchesKnownCommit } from './lib/sync-preflight.js';
import { buildGitHubPusherRequest, executeGitHubPusherTool, parseAgentTask } from './lib/github-pusher-agent.js';
import { preservePrivateRepositoryConsent } from './lib/github-oauth.js';

const app = express();
const env = (name, fallback, range) => envInt(process.env, name, fallback, range);
const PORT = env('PORT', 4173, { max: 65535 });
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = process.cwd();
const gitNullDevice = process.platform === 'win32' ? 'NUL' : os.devNull;
const APPLICATIONS = path.join(ROOT, 'application');
const APPLICATION_PLATFORMS = {
  windows: ['.msi', '.exe'],
  macos: ['.dmg', '.pkg', '.zip'],
  android: ['.apk', '.aab'],
  linux: ['.AppImage', '.deb', '.rpm', '.zip']
};
const LOCAL_DATA = path.join(ROOT, 'data');
const UPLOAD_TEMP = path.join(LOCAL_DATA, 'uploads');
const MAX_FILES = env('MAX_UPLOAD_FILES', 20000);
const MAX_FILE_SIZE = env('MAX_FILE_SIZE_MB', 100) * 1024 * 1024;
const MAX_TOTAL_UPLOAD = env('MAX_TOTAL_UPLOAD_MB', 500) * 1024 * 1024;
// Matches the gpp-private bucket's file_size_limit in supabase/schema.sql (200 MB).
const MAX_ARCHIVE_SIZE = env('MAX_ARCHIVE_MB', 200) * 1024 * 1024;
const MAX_EXTRACTED_BYTES = env('MAX_EXTRACTED_MB', 1500) * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = env('MAX_ARCHIVE_ENTRIES', 50000);
const MAX_DECOMPRESSION_RATIO = env('MAX_DECOMPRESSION_RATIO', 200);
const MAX_SNAPSHOTS = env('MAX_SNAPSHOTS_PER_PROJECT', 10);
const SESSION_TTL_MS = env('SESSION_TTL_DAYS', 7) * 24 * 60 * 60 * 1000;
const LOGIN_CODE_TTL_MS = 2 * 60 * 1000;
const OAUTH_ATTEMPT_TTL_MS = 10 * 60 * 1000;
const SSE_TICKET_TTL_MS = 5 * 60 * 1000;
const SYNC_MS = env('SYNC_INTERVAL_MS', 30000, { min: 1000 });
// Keep only a handful of verified, read-only editor workspaces on this Render instance.
const EDITOR_CACHE_TTL_MS = env('EDITOR_CACHE_TTL_MS', 60000, { min: 1000 });
const EDITOR_CACHE_MAX_PROJECTS = env('EDITOR_CACHE_MAX_PROJECTS', 3, { min: 1 });
const EDITOR_CACHE_MAX_MB = env('EDITOR_CACHE_MAX_MB', 80, { min: 1 });
// Each git call is killed after GIT_TIMEOUT_MS; a whole push/fetch/upload/sync job stops issuing
// git calls after JOB_TIMEOUT_MS. GitHub API calls time out after 30 s. Supabase calls (including
// archive uploads of up to MAX_ARCHIVE_MB) time out after SUPABASE_TIMEOUT_MS.
const GIT_TIMEOUT_MS = env('GIT_TIMEOUT_MS', 5 * 60 * 1000, { min: 1000 });
const JOB_TIMEOUT_MS = env('JOB_TIMEOUT_MS', 10 * 60 * 1000, { min: 1000 });
const GITHUB_TIMEOUT_MS = 30 * 1000;
const GROQ_AGENT_TIMEOUT_MS = env('GROQ_AGENT_TIMEOUT_MS', 15 * 60 * 1000, { min: 1000 });
const GROQ_AGENT_MODEL = process.env.GROQ_AGENT_MODEL || 'openai/gpt-oss-120b';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const SUPABASE_TIMEOUT_MS = env('SUPABASE_TIMEOUT_MS', 5 * 60 * 1000, { min: 1000 });
const APP_NAME = process.env.APP_NAME || 'GitHub Pusher Studio';
const SESSION_COOKIE = 'gpp_session';
const OAUTH_BINDING_COOKIE = 'gpp_oauth_pre';
// Shared custom URI scheme for Android and Electron desktop OAuth handoff.
const NATIVE_OAUTH_REDIRECT_URI = 'com.githubprojectpusher.app://auth/callback';
const NATIVE_OAUTH_NONCE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const isProd = process.env.NODE_ENV === 'production';
const STORAGE_BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'gpp-private';
const FRONTEND_URL = String(process.env.FRONTEND_URL || '').trim().replace(/\/$/, '');
const FRONTEND_ORIGIN = (() => { try { return FRONTEND_URL ? new URL(FRONTEND_URL).origin : ''; } catch { return ''; } })();
const ALLOWED_GITHUB_USER_IDS = new Set(String(process.env.ALLOWED_GITHUB_USER_IDS || '').split(',').map(v => v.trim()).filter(Boolean));
const REQUIRE_GITHUB_ALLOWLIST = String(process.env.REQUIRE_GITHUB_ALLOWLIST || '').toLowerCase() === 'true';
// Use public_repo by default and request repo only after explicit private-repository consent.
// A pre-existing token may still have delete_repo, but this app never requests that scope.
const GITHUB_PUBLIC_SCOPE = 'public_repo';
const GITHUB_PRIVATE_SCOPE = 'repo';
function assertGitHubRepoAccess(user, repo) {
  if (repo?.private && user.privateReposEnabled !== true) {
    throw new AppError('PRIVATE_REPO_PERMISSION_REQUIRED', 'Grant private repository access from My GitHub Projects before using this repository.', { status: 403 });
  }
  return repo;
}

const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);
if (TRUST_PROXY !== undefined) app.set('trust proxy', TRUST_PROXY);
// Only these origins get credentialed CORS and pass ensureRequestProtection.
const ORIGIN_POLICY = createOriginPolicy({ isProd, frontendUrl: FRONTEND_URL, publicBaseUrl: process.env.PUBLIC_BASE_URL });
if (isProd && !FRONTEND_URL) console.warn('FRONTEND_URL is not set: a separately hosted frontend (e.g. GitHub Pages) will be refused. Set FRONTEND_URL to its URL.');
const MAX_CONCURRENT_JOBS = env('MAX_CONCURRENT_JOBS', 2);
const JOB_GATE = createJobGate({ maxConcurrent: MAX_CONCURRENT_JOBS, maxPerUser: 1 });

const SUPABASE_SERVER_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const hasSupabase = Boolean(process.env.SUPABASE_URL && SUPABASE_SERVER_KEY);
if (isProd && !hasSupabase) {
  throw new Error('Persistent storage is required in production. Set SUPABASE_URL and SUPABASE_SECRET_KEY.');
}

// Every Supabase request (database and Storage) is abandoned after SUPABASE_TIMEOUT_MS.
const supabaseFetch = (url, options = {}) => fetch(url, {
  ...options,
  signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(SUPABASE_TIMEOUT_MS)]) : AbortSignal.timeout(SUPABASE_TIMEOUT_MS)
});
const supabase = hasSupabase
  ? createClient(process.env.SUPABASE_URL, SUPABASE_SERVER_KEY, { auth: { autoRefreshToken: false, persistSession: false }, global: { fetch: supabaseFetch } })
  : null;

await fs.mkdir(UPLOAD_TEMP, { recursive: true });
await fs.mkdir(APPLICATIONS, { recursive: true });
await Promise.all(Object.keys(APPLICATION_PLATFORMS).map(platform => fs.mkdir(path.join(APPLICATIONS, platform), { recursive: true })));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_TEMP),
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}-${normalizeName(path.basename(file.originalname || 'file'))}`)
  }),
  // Without preservePath busboy cuts every name down to its basename, which put all files at the
  // project root and let same-named files in different folders overwrite each other.
  preservePath: true,
  limits: { files: MAX_FILES, fileSize: MAX_FILE_SIZE, fieldSize: 16 * 1024 * 1024 }
});

app.use((req, res, next) => {
  const origin = req.get('Origin');
  if (origin && allowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: [
        "'self'",
        ...(FRONTEND_ORIGIN ? [FRONTEND_ORIGIN] : []),
        // Allow local development origins
        ...(!isProd ? ['http://localhost:*', 'http://127.0.0.1:*'] : [])
      ],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'", 'https://github.com'],
      frameAncestors: ["'none'"],
      workerSrc: ["'self'"]
    }
  },
  referrerPolicy: { policy: 'no-referrer' },
  hsts: isProd ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(ROOT, 'public')));

function supabaseRequired() {
  if (!supabase) throw new Error('Supabase persistence is not configured.');
}

function nowIso() { return new Date().toISOString(); }
function normalizeName(s) {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'project';
}
function safeRelative(rel) {
  // Handle empty or whitespace-only paths (files selected individually without folder context)
  const raw = String(rel || '').trim();
  if (!raw) return null;
  const n = path.posix.normalize(raw.replaceAll('\\', '/'));
  if (!n || n === '.' || n.startsWith('../') || n.includes('/../') || path.posix.isAbsolute(n)) return null;
  return n;
}
function secretKey() {
  const secret = process.env.TOKEN_ENCRYPTION_KEY;
  if (!secret) return crypto.createHash('sha256').update(process.env.SESSION_SECRET || 'development-only-insecure-secret').digest();
  if (/^[0-9a-fA-F]{64}$/.test(secret)) return Buffer.from(secret, 'hex');
  const decoded = Buffer.from(secret, 'base64');
  if (decoded.length === 32) return decoded;
  throw new Error('TOKEN_ENCRYPTION_KEY must be 64 hex characters or a base64-encoded 32-byte key.');
}
function sessionSecret() {
  const secret = process.env.SESSION_SECRET;
  if (isProd && (!secret || secret.length < 32)) throw new Error('SESSION_SECRET must be at least 32 characters in production.');
  return secret || 'development-only-insecure-secret';
}
const ENCRYPTION_KEY = secretKey();
const SESSION_HASH_KEY = crypto.createHash('sha256').update(sessionSecret()).digest();
function hashSecret(value) { return crypto.createHmac('sha256', SESSION_HASH_KEY).update(String(value)).digest('hex'); }
function randomToken(bytes = 32) { return crypto.randomBytes(bytes).toString('base64url'); }
function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}
function decrypt(value) {
  const [ivS, tagS, dataS] = String(value).split('.');
  if (!ivS || !tagS || !dataS) throw new Error('Encrypted value is malformed.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, Buffer.from(ivS, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagS, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataS, 'base64url')), decipher.final()]).toString('utf8');
}
function publicBaseUrl(req) {
  return String(process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}
function allowedOrigin(origin) { return ORIGIN_POLICY.allowed(origin); }
function allowedReturnTo(value, req) {
  if (!value) return null;
  try {
    const parsed = new URL(String(value));
    const own = new URL(publicBaseUrl(req));
    const allowed = new Set([own.origin, FRONTEND_ORIGIN].filter(Boolean));
    if (!allowed.has(parsed.origin)) return null;
    if (!isProd && parsed.hostname === '127.0.0.1') return `${parsed.origin}${parsed.pathname}${parsed.search}`;
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch { return null; }
}
function parseCookies(req) {
  const out = {};
  for (const pair of String(req.headers.cookie || '').split(';')) {
    const i = pair.indexOf('=');
    if (i < 0) continue;
    out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  return out;
}
function cookieOptions() {
  const sameSite = process.env.COOKIE_SAMESITE || 'Lax';
  const secure = isProd || process.env.COOKIE_SECURE === 'true';
  return `Path=/; HttpOnly; SameSite=${sameSite}${secure ? '; Secure' : ''}`;
}
function oauthBindingCookieOptions(maxAgeSeconds = Math.ceil(OAUTH_ATTEMPT_TTL_MS / 1000)) {
  const secure = isProd || process.env.COOKIE_SECURE === 'true';
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}
function isNativeOAuthReturnTo(value) {
  try {
    const target = new URL(String(value || ''));
    return target.protocol === 'com.githubprojectpusher.app:'
      && target.hostname === 'auth'
      && target.pathname === '/callback'
      && NATIVE_OAUTH_NONCE_PATTERN.test(target.searchParams.get('nonce') || '');
  } catch { return false; }
}
function clearOAuthBindingCookie() {
  return `${OAUTH_BINDING_COOKIE}=; ${oauthBindingCookieOptions(0)}`;
}
function getBearerToken(req) {
  const header = req.get('Authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}
function requestHasBearer(req) { return Boolean(getBearerToken(req)); }

// `build` receives the client only after the configuration check, so a missing Supabase setup is
// reported as such instead of as "Cannot read properties of null (reading 'from')".
async function queryOne(table, build) {
  supabaseRequired();
  const { data, error } = await build(supabase);
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

function userFromRow(row) {
  if (!row) return null;
  return {
    id: String(row.id), login: row.login, name: row.name, avatar: row.avatar,
    githubTokenEnc: row.github_token_enc, githubRefreshTokenEnc: row.github_refresh_token_enc,
    githubExpiresAt: row.github_expires_at ? new Date(row.github_expires_at).getTime() : null,
    githubRefreshExpiresAt: row.github_refresh_expires_at ? new Date(row.github_refresh_expires_at).getTime() : null,
    privateReposEnabled: row.github_private_repos_enabled === true
  };
}
function projectFromRow(row) {
  if (!row) return null;
  return {
    id: row.id, userId: row.user_id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at,
    syncState: row.sync_state, syncMessage: row.sync_message, repoId: row.repo_id, repoFullName: row.repo_full_name,
    repoUrl: row.repo_url, remoteUrl: row.remote_url, branch: row.branch, lastPushedAt: row.last_pushed_at,
    lastPushedCommit: row.last_pushed_commit, lastSyncAt: row.last_sync_at, lastPulledCommit: row.last_pulled_commit,
    lastCheckedAt: row.last_checked_at, fileCount: row.file_count || 0, storagePath: row.storage_path,
    lastLocalChangeAt: row.last_local_change_at, lastGithubChangeAt: row.last_github_change_at
  };
}
function projectToRow(p) {
  return {
    id: p.id, user_id: p.userId, name: p.name, created_at: p.createdAt, updated_at: p.updatedAt,
    sync_state: p.syncState || 'local', sync_message: p.syncMessage || null, repo_id: p.repoId == null ? null : String(p.repoId),
    repo_full_name: p.repoFullName || null, repo_url: p.repoUrl || null, remote_url: p.remoteUrl || null,
    branch: p.branch || null, last_pushed_at: p.lastPushedAt || null, last_pushed_commit: p.lastPushedCommit || null,
    last_sync_at: p.lastSyncAt || null, last_pulled_commit: p.lastPulledCommit || null,
    last_checked_at: p.lastCheckedAt || null, file_count: Number(p.fileCount || 0), storage_path: p.storagePath || null,
    last_local_change_at: p.lastLocalChangeAt || null, last_github_change_at: p.lastGithubChangeAt || null
  };
}

async function dbUserUpsert(user) {
  const row = {
    id: String(user.id), login: user.login, name: user.name, avatar: user.avatar,
    github_token_enc: user.githubTokenEnc, github_refresh_token_enc: user.githubRefreshTokenEnc || null,
    github_expires_at: user.githubExpiresAt ? new Date(user.githubExpiresAt).toISOString() : null,
    github_refresh_expires_at: user.githubRefreshExpiresAt ? new Date(user.githubRefreshExpiresAt).toISOString() : null,
    github_private_repos_enabled: user.privateReposEnabled === true,
    updated_at: nowIso()
  };
  await queryOne('users', db => db.from('users').upsert(row, { onConflict: 'id' }));
  return user;
}
async function dbGetUser(userId) {
  const data = await queryOne('users', db => db.from('users').select('*').eq('id', String(userId)).maybeSingle());
  return userFromRow(data);
}
async function dbGetProject(projectId) {
  const data = await queryOne('projects', db => db.from('projects').select('*').eq('id', projectId).maybeSingle());
  return projectFromRow(data);
}
async function dbListProjects(userId) {
  const data = await queryOne('projects', db => db.from('projects').select('*').eq('user_id', String(userId)).order('name', { ascending: true }));
  return (data || []).map(projectFromRow);
}
async function dbUpsertProject(project) {
  const row = projectToRow(project);
  try {
    await queryOne('projects', db => db.from('projects').upsert(row, { onConflict: 'id' }));
  } catch (e) {
    // If the database is missing the change tracking columns, drop them and retry
    if (e.message && (e.message.includes('last_github_change_at') || e.message.includes('last_local_change_at'))) {
      const fallback = { ...row };
      delete fallback.last_local_change_at;
      delete fallback.last_github_change_at;
      await queryOne('projects', db => db.from('projects').upsert(fallback, { onConflict: 'id' }));
      console.warn('Database missing change tracking columns. Run supabase/schema.sql to add them.');
    } else {
      throw e;
    }
  }
  return project;
}
async function dbDeleteProject(projectId, userId) {
  await queryOne('projects', db => db.from('projects').delete().eq('id', projectId).eq('user_id', String(userId)));
}
async function dbUpsertProjectBranch({ projectId, userId, branch, commitSha, storagePath }) {
  await queryOne('project_branches', db => db.from('project_branches').upsert({
    project_id: projectId, user_id: String(userId), branch_name: branch,
    commit_sha: commitSha, storage_path: storagePath, updated_at: nowIso()
  }, { onConflict: 'project_id,branch_name' }));
}
async function dbGetProjectBranch(projectId, userId, branch) {
  return queryOne('project_branches', db => db.from('project_branches').select('branch_name,commit_sha,storage_path').eq('project_id', projectId).eq('user_id', String(userId)).eq('branch_name', branch).maybeSingle());
}
async function dbListProjectBranches(projectId, userId) {
  return queryOne('project_branches', db => db.from('project_branches').select('branch_name,commit_sha,storage_path').eq('project_id', projectId).eq('user_id', String(userId)));
}
async function dbListUsers() {
  const data = await queryOne('users', db => db.from('users').select('*'));
  return (data || []).map(userFromRow);
}
async function dbListConnectedProjects() {
  const result = [];
  // Paginate: Supabase/PostgREST commonly caps one query at 1,000 rows.
  for (let offset = 0; ; offset += 1000) {
    const page = await queryOne('projects', db => db.from('projects').select('*').not('repo_full_name', 'is', null).order('id').range(offset, offset + 999));
    result.push(...(page || []).filter(row => row.repo_full_name).map(projectFromRow));
    if (!page || page.length < 1000) break;
  }
  return result;
}

async function createSession(userId) {
  const token = randomToken(32);
  await queryOne('sessions', db => db.from('sessions').insert({ id: hashSecret(token), user_id: String(userId), created_at: nowIso(), expires_at: new Date(Date.now() + SESSION_TTL_MS).toISOString() }));
  return token;
}
async function sessionFromToken(token) {
  if (!token) return null;
  // Embed the session's user in the same PostgREST request (instead of two round trips).
  const data = await queryOne('sessions', db => db.from('sessions').select('*, users(*)').eq('id', hashSecret(token)).maybeSingle());
  if (!data) return null;
  if (new Date(data.expires_at).getTime() < Date.now()) {
    await queryOne('sessions', db => db.from('sessions').delete().eq('id', data.id));
    return null;
  }
  // Legacy mock backends without the embedded relation still work with the old lookup.
  const user = Object.hasOwn(data, 'users') ? userFromRow(data.users) : await dbGetUser(data.user_id);
  if (!user) return null;
  return { sid: data.id, token, user };
}
async function deleteSession(token) {
  if (!token) return;
  await queryOne('sessions', db => db.from('sessions').delete().eq('id', hashSecret(token)));
}
async function getSession(req, res, { createAnonymous = false } = {}) {
  const bearer = getBearerToken(req);
  if (bearer) return sessionFromToken(bearer);
  const cookie = parseCookies(req)[SESSION_COOKIE];
  if (cookie) {
    const session = await sessionFromToken(cookie);
    if (session) return session;
  }
  if (!createAnonymous) return null;
  const token = randomToken(32);
  await queryOne('sessions', db => db.from('sessions').insert({ id: hashSecret(token), user_id: null, created_at: nowIso(), expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString() }));
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; ${cookieOptions()}`);
  return { sid: hashSecret(token), token, user: null };
}
async function authUser(req, res, required = true) {
  const session = await getSession(req, res);
  if (!session?.user) {
    if (required) res.status(401).json({ error: 'Please sign in with GitHub.', code: 'NOT_SIGNED_IN' });
    return null;
  }
  return { ...session, user: session.user };
}

async function createOAuthAttempt(state, codeVerifier, returnTo, browserBinding, privateReposRequested) {
  await queryOne('oauth_attempts', db => db.from('oauth_attempts').insert({
    state_hash: hashSecret(state), code_verifier: codeVerifier, return_to: returnTo,
    client_cookie_hash: hashSecret(browserBinding),
    private_repos_requested: privateReposRequested,
    created_at: nowIso(), expires_at: new Date(Date.now() + OAUTH_ATTEMPT_TTL_MS).toISOString()
  }));
}
async function consumeOAuthAttempt(state, browserBinding) {
  const row = await queryOne('oauth_attempts', db => db.from('oauth_attempts').select('*').eq('state_hash', hashSecret(state)).maybeSingle());
  if (!row) return null;
  await queryOne('oauth_attempts', db => db.from('oauth_attempts').delete().eq('state_hash', hashSecret(state)));
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  // Native clients return through a registered URI rather than the system browser's cookie jar.
  // State + PKCE remain mandatory; the browser-binding cookie remains required for web attempts.
  const isNativeAttempt = isNativeOAuthReturnTo(row.return_to);
  if (!isNativeAttempt && (!browserBinding || !row.client_cookie_hash || hashSecret(browserBinding) !== row.client_cookie_hash)) return null;
  return row;
}
async function createLoginCode(userId) {
  const code = randomToken(32);
  await queryOne('login_codes', db => db.from('login_codes').insert({ code_hash: hashSecret(code), user_id: String(userId), created_at: nowIso(), expires_at: new Date(Date.now() + LOGIN_CODE_TTL_MS).toISOString() }));
  return code;
}
async function consumeLoginCode(code) {
  const row = await queryOne('login_codes', db => db.from('login_codes').select('*').eq('code_hash', hashSecret(code)).maybeSingle());
  if (!row) return null;
  await queryOne('login_codes', db => db.from('login_codes').delete().eq('code_hash', hashSecret(code)));
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}
async function createSseTicket(userId) {
  const ticket = randomToken(24);
  await queryOne('sse_tickets', db => db.from('sse_tickets').insert({ ticket_hash: hashSecret(ticket), user_id: String(userId), created_at: nowIso(), expires_at: new Date(Date.now() + SSE_TICKET_TTL_MS).toISOString() }));
  return ticket;
}
async function consumeSseTicket(ticket) {
  if (!ticket) return null;
  const row = await queryOne('sse_tickets', db => db.from('sse_tickets').select('*').eq('ticket_hash', hashSecret(ticket)).maybeSingle());
  if (!row) return null;
  await queryOne('sse_tickets', db => db.from('sse_tickets').delete().eq('ticket_hash', row.ticket_hash));
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  const user = await dbGetUser(row.user_id);
  return user ? { user } : null;
}
async function cleanupAuthRecords() {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await Promise.all([
    queryOne('oauth_attempts', db => db.from('oauth_attempts').delete().lt('expires_at', new Date().toISOString())),
    queryOne('login_codes', db => db.from('login_codes').delete().lt('expires_at', new Date().toISOString())),
    queryOne('sse_tickets', db => db.from('sse_tickets').delete().lt('expires_at', new Date().toISOString())),
    queryOne('sessions', db => db.from('sessions').delete().lt('expires_at', new Date().toISOString()))
  ]).catch(() => {});
}

async function storageUpload(objectPath, data, contentType = 'application/octet-stream') {
  supabaseRequired();
  const sizeMB = Math.round(Buffer.byteLength(data) / 1024 / 1024);
  if (Buffer.byteLength(data) > MAX_ARCHIVE_SIZE) throw new Error(`Stored archive (${sizeMB} MB) exceeds the ${Math.round(MAX_ARCHIVE_SIZE / 1024 / 1024)} MB limit.`);
  const { error } = await supabase.storage.from(STORAGE_BUCKET).upload(objectPath, data, { contentType, upsert: true });
  if (error) {
    // Check if the error is due to the bucket file_size_limit
    if (error.message && (error.message.includes('Size') || error.message.includes('limit') || error.message.includes('exceeds'))) {
      throw new Error(`Upload (${sizeMB} MB) exceeds the storage bucket limit. Please run the updated supabase/schema.sql in your Supabase SQL Editor to increase the bucket limit.`);
    }
    throw new Error(`Storage upload failed: ${error.message}`);
  }
}
async function storageDownload(objectPath) {
  supabaseRequired();
  const { data, error } = await supabase.storage.from(STORAGE_BUCKET).download(objectPath);
  if (error || !data) {
    // Downloads report HTTP failures as a raw Response (message "{}"), so read status and body here.
    const response = error?.originalError;
    const status = typeof response?.status === 'number' ? response.status : null;
    const body = status ? await response.text().catch(() => '') : '';
    const failure = new Error(`Storage download failed for ${objectPath}: ${status ? `HTTP ${status} ${body}` : (error?.message || 'no data')}`.trim());
    failure.notFound = !error || status === 404 || /not.?found/i.test(body);
    throw failure;
  }
  return Buffer.from(await data.arrayBuffer());
}
async function storageList(prefix) {
  supabaseRequired();
  const files = [];
  const folders = [prefix];
  while (folders.length) {
    const folder = folders.pop();
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase.storage.from(STORAGE_BUCKET).list(folder, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
      if (error) throw new Error(`Storage list failed for ${folder}: ${error.message}`);
      for (const entry of data || []) {
        if (!entry.name || entry.name === '.' || entry.name === '..' || entry.name.includes('/')) continue;
        const full = `${folder}/${entry.name}`;
        if (entry.id) files.push(full);
        else if (entry.id === null) folders.push(full);
      }
      if (!data || data.length < 1000) break;
    }
  }
  return files;
}
// Removes everything stored for a project: the known paths plus anything else under its
// projects/ and snapshots/ folders. Returns the paths that could not be removed (already logged).
async function removeProjectObjects(project, known) {
  const prefixes = [`projects/${project.userId}/${project.id}`, `snapshots/${project.userId}/${project.id}`];
  const paths = new Set(known);
  for (const prefix of prefixes) {
    try { for (const p of await storageList(prefix)) paths.add(p); } catch (e) { console.error(`Remove project ${project.id}: ${e.message}`); }
  }
  try {
    await storageRemove([...paths]);
    return [];
  } catch (e) {
    console.error(`Remove project ${project.id}: orphaned storage objects ${[...paths].join(', ')}: ${e.message}`);
    return [...paths];
  }
}
async function storageRemove(paths) {
  if (!paths.length) return;
  supabaseRequired();
  const { error } = await supabase.storage.from(STORAGE_BUCKET).remove(paths);
  if (error) throw new Error(`Storage delete failed: ${error.message}`);
}

// Confirms an uploaded object is really in Storage with the expected size.
async function storageVerify(objectPath, expectedBytes) {
  supabaseRequired();
  const { data, error } = await supabase.storage.from(STORAGE_BUCKET).info(objectPath);
  if (error || !data) throw new Error(`Storage verification failed for ${objectPath}: ${error?.message || 'object not found'}`);
  const size = Number(data.size ?? data.metadata?.size);
  if (Number.isFinite(size) && size !== expectedBytes) throw new Error(`Storage verification failed for ${objectPath}: stored ${size} bytes, expected ${expectedBytes}.`);
}
function manifestPathFor(storagePath) { return path.posix.join(path.posix.dirname(storagePath), 'manifest.json'); }
async function loadManifest(storagePath) {
  let buf;
  try { buf = await storageDownload(manifestPathFor(storagePath)); } catch (e) {
    if (e.notFound) return null; // stored before manifests existed
    throw e;
  }
  return JSON.parse(buf.toString('utf8'));
}

// Patterns to skip when creating archives (large generated files that bloat storage) live in
// lib/push-core.js: createArchive matches them as top-level entries, countFiles as any directory name.
async function createArchive(sourceDir, destination, includeGit = true) {
  // Use '.' as the entry so tar walks the tree — skip patterns are handled in the filter
  const entries = ['.'];
  let entryCount = 0;
  let uncompressedBytes = 0;
  let skippedDirs = 0;
  let skippedFiles = 0;
  await tar.c({
    gzip: true, file: destination, cwd: sourceDir, portable: true,
    filter: (entryPath, stat) => {
      entryCount += 1;
      if (entryCount > MAX_ARCHIVE_ENTRIES) throw new Error(`Project contains more than ${MAX_ARCHIVE_ENTRIES} archive entries.`);
      if (stat.isSymbolicLink() || stat.isSocket() || stat.isBlockDevice() || stat.isCharacterDevice() || stat.isFIFO()) {
        throw new Error('Project archives cannot contain symbolic links, device files, sockets, or FIFOs.');
      }
      // Normalize entry path: tar with entries=['.'] produces paths like './.git' or './node_modules/file.js'
      // Strip the leading './' so we can match against directory names directly
      const normalized = entryPath && entryPath.startsWith('./') ? entryPath.slice(2) : (entryPath || '');
      // Skip .git directory when not including git
      if (!includeGit && (normalized === '.git' || normalized.startsWith('.git/'))) {
        if (stat.isDirectory()) skippedDirs++;
        else skippedFiles++;
        return false;
      }
      // Skip large generated directories by checking the first path component
      const firstComponent = normalized.split('/')[0];
      if (firstComponent && ARCHIVE_SKIP_NAMES.has(firstComponent)) {
        if (stat.isDirectory()) skippedDirs++;
        else skippedFiles++;
        return false;
      }
      if (stat.isFile()) {
        uncompressedBytes += Number(stat.size || 0);
        if (uncompressedBytes > MAX_EXTRACTED_BYTES) throw new Error(`Project contents exceed the ${Math.round(MAX_EXTRACTED_BYTES / 1024 / 1024)} MB expanded archive limit.`);
      }
      return true;
    }
  }, entries);
  if (skippedDirs > 0 || skippedFiles > 0) {
    console.log(`Archive skipped ${skippedDirs} dirs and ${skippedFiles} files (node_modules, .git, etc.)`);
  }
  const stat = await fs.stat(destination);
  if (stat.size > MAX_ARCHIVE_SIZE) throw new Error(`Project archive exceeds ${Math.round(MAX_ARCHIVE_SIZE / 1024 / 1024)} MB. Reduce the project size or increase the configured storage limit on a paid storage plan.`);
  return stat.size;
}
async function extractArchive(buffer, destination) {
  const archive = path.join(os.tmpdir(), `gpp-archive-${crypto.randomUUID()}.tgz`);
  await fs.writeFile(archive, buffer);
  try {
    let entryCount = 0;
    let uncompressedBytes = 0;
    await tar.x({
      file: archive, cwd: destination, strict: true, preservePaths: false,
      maxDecompressionRatio: MAX_DECOMPRESSION_RATIO,
      maxDepth: 64,
      filter: (_entryPath, entry) => {
        entryCount += 1;
        if (entryCount > MAX_ARCHIVE_ENTRIES) throw new Error(`Archive contains more than ${MAX_ARCHIVE_ENTRIES} entries.`);
        if (['SymbolicLink', 'Link', 'CharacterDevice', 'BlockDevice', 'FIFO'].includes(entry.type)) throw new Error('Archive contains unsupported link/device entries.');
        uncompressedBytes += Number(entry.size || 0);
        if (uncompressedBytes > MAX_EXTRACTED_BYTES) throw new Error(`Expanded archive exceeds the ${Math.round(MAX_EXTRACTED_BYTES / 1024 / 1024)} MB limit.`);
        return true;
      }
    });
  } finally {
    await fs.rm(archive, { force: true });
  }
}
// Each restored workspace is verified against its stored manifest before it can be read.
// Mutating operations use their own temporary workspace; only editor GETs can reuse this cache.
async function restoreWorkspace(project, work) {
  if (project?.storagePath) {
    try {
      const manifest = await loadManifest(project.storagePath);
      const archive = await storageDownload(project.storagePath);
      await extractArchive(archive, work);
      const { fileCount, legacy } = await verifyRestoredWorkspace(work, manifest);
      console.log(`withWorkspace: restored ${fileCount} files${legacy ? ' (no manifest, legacy project)' : ' (matches manifest)'} for project ${project.id}`);
      return { cacheable: Boolean(manifest && Number.isFinite(manifest.totalBytes) && manifest.totalBytes <= EDITOR_CACHE_MAX_MB * 1024 * 1024) };
    } catch (e) {
      if (e instanceof PushError) throw e;
      throw new PushError('RESTORE_FAILED', 'The stored copy of this project could not be restored from cloud storage. Nothing was sent to GitHub.', { status: 502, internal: e.message });
    }
  } else if (Number(project?.fileCount || 0) > 0) {
    throw new PushError('RESTORE_FAILED', 'This project has no stored copy in cloud storage (it was never saved successfully). Remove the project and add it again. Nothing was sent to GitHub.', { status: 422 });
  }
  return { cacheable: false };
}
async function withWorkspace(project, fn) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'gpp-project-'));
  try {
    await restoreWorkspace(project, work);
    return await fn(work);
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

const editorWorkspaces = new Map();
async function evictEditorWorkspace(projectId) {
  const entry = editorWorkspaces.get(projectId);
  if (!entry) return;
  editorWorkspaces.delete(projectId);
  if (entry.inUse) { entry.pendingDelete = true; return; }
  await fs.rm(entry.dir, { recursive: true, force: true }).catch(() => {});
}
async function withEditorWorkspace(project, fn) {
  const now = Date.now();
  // Do not remove a workspace while a read from another project is using it.
  for (const [id, entry] of editorWorkspaces) {
    if (!entry.inUse && now - entry.lastUsed >= EDITOR_CACHE_TTL_MS) await evictEditorWorkspace(id);
  }
  let entry = editorWorkspaces.get(project.id);
  if (entry && entry.storagePath !== project.storagePath) {
    await evictEditorWorkspace(project.id);
    entry = null;
  }
  if (!entry) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gpp-editor-'));
    let cacheable = false;
    try { ({ cacheable } = await restoreWorkspace(project, dir)); }
    catch (error) { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); throw error; }
    if (!cacheable) {
      try { return await fn(dir); }
      finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
    }
    entry = { dir, storagePath: project.storagePath, inUse: 0, lastUsed: now, pendingDelete: false };
    editorWorkspaces.set(project.id, entry);
    // LRU eviction, never affecting another request currently browsing its cache.
    while (editorWorkspaces.size > EDITOR_CACHE_MAX_PROJECTS) {
      const victim = [...editorWorkspaces.entries()].find(([id, value]) => id !== project.id && !value.inUse);
      if (!victim) break;
      await evictEditorWorkspace(victim[0]);
    }
  }
  entry.inUse++;
  try { return await fn(entry.dir); }
  finally {
    entry.inUse--;
    entry.lastUsed = Date.now();
    if (!entry.inUse && entry.pendingDelete) {
      await fs.rm(entry.dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
// Uploads the working tree plus a manifest of its files, and confirms both landed in Storage.
async function persistWorkingTree(project, work) {
  // The project archive may be overwritten at the same storage path; cached reads must expire.
  await evictEditorWorkspace(project.id);
  const archive = path.join(os.tmpdir(), `gpp-working-${crypto.randomUUID()}.tgz`);
  try {
    // Exclude .git from the archive — it will be recreated by ensureGit on next workspace load
    const archiveSize = await createArchive(work, archive, false);
    const manifest = await buildManifest(work);
    console.log(`persistWorkingTree: archiving ${manifest.fileCount} files (${Math.round(archiveSize / 1024)} KB) for project ${project.id}`);
    const buf = await fs.readFile(archive);
    const objectPath = project.storagePath || `projects/${project.userId}/${project.id}/working.tgz`;
    const manifestBuf = Buffer.from(JSON.stringify(manifest));
    await storageUpload(objectPath, buf, 'application/gzip');
    await storageUpload(manifestPathFor(objectPath), manifestBuf, 'application/json');
    await storageVerify(objectPath, buf.length);
    await storageVerify(manifestPathFor(objectPath), manifestBuf.length);
    console.log(`persistWorkingTree: uploaded and verified archive for project ${project.id} at ${objectPath} (${Math.round(buf.length / 1024)} KB)`);
    return { storagePath: objectPath, archiveBytes: buf.length, manifest };
  } finally {
    await fs.rm(archive, { force: true }).catch(() => {});
  }
}
async function countFiles(root, { includeGit = true, includeSkipped = true } = {}) {
  let count = 0;
  async function walk(dir) {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      // Skip .git unless explicitly included
      if (e.name === '.git' && !includeGit) continue;
      // Skip large generated directories unless explicitly included
      if (ARCHIVE_SKIP_NAMES.has(e.name) && !includeSkipped) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p); else count++;
    }
  }
  await walk(root);
  return count;
}
async function sha256File(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
async function snapshotProject(project, work, label) {
  const archive = path.join(os.tmpdir(), `gpp-snapshot-${crypto.randomUUID()}.tgz`);
  try {
    await createArchive(work, archive, false);
    const hash = await sha256File(archive);
    const existing = await queryOne('snapshots', db => db.from('snapshots').select('*').eq('project_id', project.id).eq('content_hash', hash).order('created_at', { ascending: false }).limit(1).maybeSingle());
    if (existing) return existing;
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const objectPath = `snapshots/${project.userId}/${project.id}/${stamp}-${normalizeName(label)}.tgz`;
    await storageUpload(objectPath, await fs.readFile(archive), 'application/gzip');
    const row = { id: crypto.randomUUID(), project_id: project.id, user_id: project.userId, label, created_at: nowIso(), storage_path: objectPath, content_hash: hash };
    await queryOne('snapshots', db => db.from('snapshots').insert(row));
    const older = await queryOne('snapshots', db => db.from('snapshots').select('*').eq('project_id', project.id).order('created_at', { ascending: false }));
    const stale = (older || []).slice(MAX_SNAPSHOTS);
    if (stale.length) {
      await storageRemove(stale.map(s => s.storage_path));
      await queryOne('snapshots', db => db.from('snapshots').delete().in('id', stale.map(s => s.id)));
    }
    return row;
  } finally {
    await fs.rm(archive, { force: true }).catch(() => {});
  }
}
async function listSnapshots(projectId, userId) {
  const data = await queryOne('snapshots', db => db.from('snapshots').select('id,label,created_at,content_hash').eq('project_id', projectId).eq('user_id', String(userId)).order('created_at', { ascending: false }));
  return (data || []).map(row => ({ id: row.id, label: row.label, createdAt: row.created_at, hash: row.content_hash }));
}
async function updateProject(projectId, userId, patch) {
  const current = await dbGetProject(projectId);
  if (!current || String(current.userId) !== String(userId)) throw new AppError('PROJECT_NOT_FOUND', 'Project not found.', { status: 404 });
  const updated = { ...current, ...patch, updatedAt: nowIso() };
  await dbUpsertProject(updated);
  return updated;
}

function githubHeaders(token) {
  return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': APP_NAME };
}
// Every call times out after GITHUB_TIMEOUT_MS. Idempotent GETs are retried twice on network
// errors, timeouts and 5xx; writes (POST/DELETE) are never retried.
// `onResponse` receives the successful Response, for callers that need its headers.
async function githubFetch(url, { onResponse, ...options } = {}) {
  const { signal: externalSignal, ...requestOptions } = options;
  const retries = (requestOptions.method || 'GET').toUpperCase() === 'GET' ? 2 : 0;
  for (let attempt = 0; ; attempt++) {
    const requestSignal = externalSignal ? AbortSignal.any([externalSignal, AbortSignal.timeout(GITHUB_TIMEOUT_MS)]) : AbortSignal.timeout(GITHUB_TIMEOUT_MS);
    let r;
    try {
      r = await fetch(url, { ...requestOptions, signal: requestSignal });
    } catch (e) {
      if (externalSignal?.aborted) throw new AppError('GITHUB_REQUEST_CANCELLED', 'The GitHub request was cancelled.', { status: 499 });
      if (attempt < retries) { await sleep(500 * 3 ** attempt); continue; }
      if (e.name === 'TimeoutError') throw new AppError('GITHUB_TIMEOUT', 'GitHub did not respond in time. Try again in a moment.', { status: 504, internal: `${requestOptions.method || 'GET'} ${url}: timed out after ${GITHUB_TIMEOUT_MS} ms` });
      throw new AppError('GITHUB_UNREACHABLE', 'Could not reach GitHub. Try again in a moment.', { status: 502, internal: `${requestOptions.method || 'GET'} ${url}: ${e.cause?.code || e.message}` });
    }
    if (r.status >= 500 && attempt < retries) { await r.body?.cancel(); await sleep(500 * 3 ** attempt); continue; }
    const text = await r.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!r.ok) throw githubError(r, data);
    onResponse?.(r);
    return data;
  }
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
// GitHub API failures as client-safe errors; GitHub's own text only goes to the log.
function githubError(r, data) {
  const internal = `GitHub API ${r.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`;
  if (r.status === 401) return new AppError('GITHUB_UNAUTHORIZED', 'GitHub authorization has expired or was revoked. Reconnect GitHub.', { status: 401, internal });
  if ((r.status === 403 || r.status === 429) && r.headers.get('x-ratelimit-remaining') === '0') return new AppError('GITHUB_RATE_LIMITED', 'GitHub rate limit reached. Try again later.', { status: 429, internal });
  if (r.status === 403) return new AppError('GITHUB_FORBIDDEN', 'GitHub refused this action for your account.', { status: 403, internal });
  if (r.status === 404) return new AppError('GITHUB_NOT_FOUND', 'The GitHub repository was not found or your account cannot access it.', { status: 404, internal });
  if (r.status === 422) {
    const exists = /already exists/i.test(JSON.stringify(data?.errors || data?.message || ''));
    return new AppError('GITHUB_REJECTED', exists ? 'A repository with that name already exists on your account.' : 'GitHub rejected the request.', { status: 422, internal });
  }
  return new AppError('GITHUB_ERROR', 'GitHub is not responding normally. Try again in a moment.', { status: 502, internal });
}
async function userToken(user) {
  if (!user.githubTokenEnc) return null;
  if (user.githubExpiresAt && user.githubExpiresAt - Date.now() < 60_000 && user.githubRefreshTokenEnc) {
    const refresh = decrypt(user.githubRefreshTokenEnc);
    const response = await fetch('https://github.com/login/oauth/access_token', {
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, grant_type: 'refresh_token', refresh_token: refresh })
    });
    const data = await response.json();
    if (!response.ok || data.error || !data.access_token) {
      throw new AppError('GITHUB_UNAUTHORIZED', 'GitHub authorization has expired. Reconnect GitHub.', { status: 401, internal: `Token refresh failed: ${data.error || response.status} ${data.error_description || ''}` });
    }
    user.githubTokenEnc = encrypt(data.access_token);
    user.githubRefreshTokenEnc = data.refresh_token ? encrypt(data.refresh_token) : user.githubRefreshTokenEnc;
    user.githubExpiresAt = data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null;
    user.githubRefreshExpiresAt = data.refresh_token_expires_in ? Date.now() + Number(data.refresh_token_expires_in) * 1000 : user.githubRefreshExpiresAt;
    await dbUserUpsert(user);
    return data.access_token;
  }
  return decrypt(user.githubTokenEnc);
}

function ensureRequestProtection(req, res, next) {
  if (requestHasBearer(req)) return next();
  const origin = req.get('Origin');
  if (!origin || allowedOrigin(origin)) return next();
  return res.status(403).json({ error: 'Cross-origin request blocked.', code: 'ORIGIN_NOT_ALLOWED' });
}
function sendError(res, e, context, fallback) {
  const { status, body } = errorResponse(e, { context, fallback });
  if (!res.headersSent) res.status(status).json(body);
}
// Resolves the signed-in user once, so per-user limits and job slots can key on it.
async function requireUser(req, res, next) {
  try {
    const a = await authUser(req, res);
    if (!a) return;
    req.auth = a;
    next();
  } catch (e) { sendError(res, e, 'Authentication'); }
}
// Per-IP limits run before any database work; per-user limits run after requireUser.
const MINUTE = 60 * 1000;
const apiLimit = limiter({ windowMs: MINUTE, limit: env('RATE_LIMIT_API_PER_MINUTE', 300) });
const authLimit = limiter({ windowMs: 15 * MINUTE, limit: env('RATE_LIMIT_AUTH_PER_15_MIN', 20), text: true });
const exchangeLimit = limiter({ windowMs: 15 * MINUTE, limit: env('RATE_LIMIT_AUTH_PER_15_MIN', 20) });
const pushLimit = limiter({ windowMs: 15 * MINUTE, limit: env('RATE_LIMIT_PUSH_PER_15_MIN', 20), key: 'user' });
const fetchLimit = limiter({ windowMs: 15 * MINUTE, limit: env('RATE_LIMIT_FETCH_PER_15_MIN', 30), key: 'user' });
const editorLimit = limiter({ windowMs: 15 * MINUTE, limit: env('RATE_LIMIT_EDITOR_PER_15_MIN', 300), key: 'user' });
const uploadLimit = limiter({ windowMs: 15 * MINUTE, limit: env('RATE_LIMIT_UPLOAD_PER_15_MIN', 10), key: 'user' });
const cloneLimit = limiter({ windowMs: 15 * MINUTE, limit: env('RATE_LIMIT_CLONE_PER_15_MIN', 10), key: 'user' });
const agentLimit = limiter({ windowMs: 15 * MINUTE, limit: env('RATE_LIMIT_AGENT_PER_15_MIN', 3), key: 'user' });
const heavyJob = jobSlot(JOB_GATE);
app.use('/api', apiLimit);

// The browser's list of what it is sending ({path, size}[]), so files lost on the way are noticed.
// Optional so that an older cached frontend can still upload.
function parseUploadManifest(raw) {
  if (raw === undefined || raw === '') return null;
  let list;
  try { list = JSON.parse(String(raw)); } catch { list = null; }
  if (!Array.isArray(list) || list.length > MAX_FILES) throw new AppError('INVALID_INPUT', 'The upload file list is not valid.');
  const out = new Map();
  for (const entry of list) {
    const rel = safeRelative(entry?.path);
    if (!rel || !Number.isSafeInteger(entry.size) || entry.size < 0) throw new AppError('INVALID_INPUT', 'The upload file list is not valid.');
    if (out.has(rel)) throw new AppError('DUPLICATE_PATH', `Two selected files have the same path "${rel}". Nothing was stored.`, { status: 422 });
    out.set(rel, entry.size);
  }
  return out;
}

async function sanitizeGitRepository(dir) {
  const gitPath = path.join(dir, '.git');
  let stat;
  try { stat = await fs.lstat(gitPath); } catch { return false; }
  if (!stat.isDirectory()) throw new Error('Unsupported .git layout: linked/worktree repositories are not accepted.');
  await fs.rm(path.join(gitPath, 'config'), { force: true });
  await fs.rm(path.join(gitPath, 'hooks'), { recursive: true, force: true });
  await runGit(dir, ['init']);
  await runGit(dir, ['config', 'core.hooksPath', gitNullDevice]);
  await runGit(dir, ['config', 'commit.gpgSign', 'false']);
  await runGit(dir, ['config', 'tag.gpgSign', 'false']);
  return true;
}
async function ensureGit(dir, cloneUrl) {
  await fs.mkdir(dir, { recursive: true });
  const initialized = !(await sanitizeGitRepository(dir));
  if (initialized) await runGit(dir, ['init']);
  await runGit(dir, ['config', 'core.hooksPath', gitNullDevice]);
  await runGit(dir, ['config', 'user.name', APP_NAME]);
  await runGit(dir, ['config', 'user.email', 'github-project-pusher@localhost']);
  if (cloneUrl) {
    try { await runGit(dir, ['remote', 'get-url', 'origin']); await runGit(dir, ['remote', 'set-url', 'origin', cloneUrl]); }
    catch { await runGit(dir, ['remote', 'add', 'origin', cloneUrl]); }
  }
  return initialized;
}
const runGit = createGitRunner({ timeoutMs: GIT_TIMEOUT_MS, jobTimeoutMs: JOB_TIMEOUT_MS });

function applicationFileInfo(platform, name, stat) {
  const encodedName = encodeURIComponent(name);
  return { platform, name, size: stat.size, modifiedAt: stat.mtime.toISOString(), url: `/api/applications/download/${platform}/${encodedName}` };
}
async function listApplications() {
  const out = [];
  for (const [platform, extensions] of Object.entries(APPLICATION_PLATFORMS)) {
    const dir = path.join(APPLICATIONS, platform);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      if (!extensions.some(ext => entry.name.toLowerCase().endsWith(ext.toLowerCase()))) continue;
      try { out.push(applicationFileInfo(platform, entry.name, await fs.stat(path.join(dir, entry.name)))); } catch {}
    }
  }
  return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}
function validApplication(platform, name) {
  const extensions = APPLICATION_PLATFORMS[platform];
  return Boolean(extensions && name && path.basename(name) === name && extensions.some(ext => name.toLowerCase().endsWith(ext.toLowerCase())));
}

const clients = new Map();
function broadcastClient(res, payload) { try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch {} }
function broadcast(userId, payload) { for (const [res, uid] of clients.entries()) if (uid === String(userId)) broadcastClient(res, payload); }

const projectLocks = new Map();
async function withProjectLock(projectId, fn) {
  const previous = projectLocks.get(projectId) || Promise.resolve();
  let current;
  current = previous.catch(() => {}).then(fn).finally(() => {
    if (projectLocks.get(projectId) === current) projectLocks.delete(projectId);
  });
  projectLocks.set(projectId, current);
  return current;
}

app.get('/api/auth/me', async (req, res) => {
  try {
    const a = await authUser(req, res, false);
    if (!a) return res.json({ authenticated: false });
    return res.json({ authenticated: true, user: { login: a.user.login, name: a.user.name, avatar: a.user.avatar, privateReposEnabled: a.user.privateReposEnabled === true } });
  } catch (e) { sendError(res, e, 'Session check'); }
});
app.get('/login', (req, res) => res.sendFile(path.join(ROOT, 'public', 'login.html')));
app.get('/api/auth/login', authLimit, async (req, res) => {
  try {
    if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) return res.status(503).send('GitHub OAuth is not configured on this server.');
    supabaseRequired();
    const nativeClient = String(req.query.client || '').toLowerCase();
    const privateReposRequested = ['1', 'true'].includes(String(req.query.private_repos || '').toLowerCase());
    const isNativeClient = nativeClient === 'android' || nativeClient === 'desktop';
    let returnTo;
    if (isNativeClient) {
      const mobileNonce = String(req.query.mobile_nonce || '');
      if (!NATIVE_OAUTH_NONCE_PATTERN.test(mobileNonce)) {
        return res.status(400).send('Missing or invalid native login nonce. Please retry sign-in from the installed app.');
      }
      const nativeTarget = new URL(NATIVE_OAUTH_REDIRECT_URI);
      nativeTarget.searchParams.set('nonce', mobileNonce);
      returnTo = nativeTarget.toString();
    } else {
      returnTo = allowedReturnTo(req.query.return_to, req);
      if (req.query.return_to && !returnTo) return res.status(400).send('Invalid return URL.');
    }
    const state = randomToken(24);
    const codeVerifier = randomToken(32);
    const browserBinding = randomToken(24);
    const challenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    await createOAuthAttempt(state, codeVerifier, returnTo, browserBinding, privateReposRequested);
    res.setHeader('Set-Cookie', `${OAUTH_BINDING_COOKIE}=${browserBinding}; ${oauthBindingCookieOptions()}`);
    const redirectUri = process.env.GITHUB_CALLBACK_URL || `${publicBaseUrl(req)}/auth/github/callback`;
    const u = new URL('https://github.com/login/oauth/authorize');
    u.searchParams.set('client_id', process.env.GITHUB_CLIENT_ID);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', privateReposRequested ? GITHUB_PRIVATE_SCOPE : GITHUB_PUBLIC_SCOPE);
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', challenge);
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('allow_signup', process.env.GITHUB_ALLOW_SIGNUP === 'false' ? 'false' : 'true');
    res.redirect(u.toString());
  } catch (e) {
    const { body } = errorResponse(e, { context: 'Sign-in setup' });
    res.status(500).type('text/plain').send(`GitHub sign-in could not start. ${body.error}`);
  }
});

app.get('/auth/github/callback', authLimit, async (req, res) => {
  try {
    supabaseRequired();
    if (!req.query.code || !req.query.state) return res.status(400).send('Missing OAuth code/state.');
    const browserBinding = parseCookies(req)[OAUTH_BINDING_COOKIE];
    const attempt = await consumeOAuthAttempt(String(req.query.state), browserBinding);
    if (!attempt) {
      res.setHeader('Set-Cookie', clearOAuthBindingCookie());
      return res.status(400).send('Invalid, expired, or browser-mismatched OAuth state.');
    }
    const redirectUri = process.env.GITHUB_CALLBACK_URL || `${publicBaseUrl(req)}/auth/github/callback`;
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code: req.query.code, state: req.query.state, redirect_uri: redirectUri, code_verifier: attempt.code_verifier })
    });
    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || tokenData.error || !tokenData.access_token) {
      throw new AppError('OAUTH_FAILED', 'GitHub did not accept the sign-in. Please try again.', { internal: `OAuth exchange failed: ${tokenData.error || tokenResponse.status} ${tokenData.error_description || ''}` });
    }
    const ghUser = await githubFetch('https://api.github.com/user', { headers: githubHeaders(tokenData.access_token) });
    const userId = String(ghUser.id);
    if (REQUIRE_GITHUB_ALLOWLIST && !ALLOWED_GITHUB_USER_IDS.has(userId)) return res.status(403).send('This GitHub account is not authorized to use this application.');
    const existingUser = await dbGetUser(userId);
    const user = {
      id: userId, login: ghUser.login, name: ghUser.name || ghUser.login, avatar: ghUser.avatar_url,
      githubTokenEnc: encrypt(tokenData.access_token),
      githubRefreshTokenEnc: tokenData.refresh_token ? encrypt(tokenData.refresh_token) : null,
      githubExpiresAt: tokenData.expires_in ? Date.now() + Number(tokenData.expires_in) * 1000 : null,
      githubRefreshExpiresAt: tokenData.refresh_token_expires_in ? Date.now() + Number(tokenData.refresh_token_expires_in) * 1000 : null,
      privateReposEnabled: preservePrivateRepositoryConsent(attempt.private_repos_requested, existingUser?.privateReposEnabled)
    };
    await dbUserUpsert(user);
    if (attempt.return_to) {
      const code = await createLoginCode(user.id);
      const target = new URL(attempt.return_to);
      target.searchParams.set('code', code);
      res.setHeader('Set-Cookie', clearOAuthBindingCookie());
      return res.redirect(target.toString());
    }
    const token = await createSession(user.id);
    res.setHeader('Set-Cookie', [clearOAuthBindingCookie(), `${SESSION_COOKIE}=${token}; ${cookieOptions()}`]);
    return res.redirect('/');
  } catch (e) {
    const { body } = errorResponse(e, { context: 'Sign-in callback' });
    res.status(400).type('text/plain').send(`GitHub sign-in failed. ${body.error}`);
  }
});
app.post('/api/auth/exchange', exchangeLimit, ensureRequestProtection, async (req, res) => {
  try {
    const code = parseOptionalString(req.body?.code, 'Login code', { max: 200 }) || '';
    if (!code) return res.status(400).json({ error: 'Missing login code.', code: 'INVALID_LOGIN_CODE' });
    const row = await consumeLoginCode(code);
    if (!row) return res.status(401).json({ error: 'Login code is invalid or expired.', code: 'INVALID_LOGIN_CODE' });
    const token = await createSession(row.user_id);
    const user = await dbGetUser(row.user_id);
    return res.json({ token, user: { login: user.login, name: user.name, avatar: user.avatar } });
  } catch (e) { sendError(res, e, 'Login code exchange'); }
});
app.post('/api/auth/logout', ensureRequestProtection, async (req, res) => {
  try {
    const bearer = getBearerToken(req);
    const cookie = parseCookies(req)[SESSION_COOKIE];
    await deleteSession(bearer || cookie);
    if (cookie) res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; ${cookieOptions()}; Max-Age=0`);
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'Logout'); }
});

app.get('/api/applications', async (_req, res) => { try { res.setHeader('Cache-Control', 'no-store'); res.json(await listApplications()); } catch (e) { sendError(res, e, 'List applications'); } });
app.get('/api/applications/download/:platform/:name', async (req, res) => {
  const { platform, name } = req.params;
  if (!validApplication(platform, name)) return res.status(404).json({ error: 'Application build not found.', code: 'NOT_FOUND' });
  const file = path.join(APPLICATIONS, platform, name);
  try { await fs.access(file); res.download(file, name); } catch { res.status(404).json({ error: 'Application build not found.', code: 'NOT_FOUND' }); }
});

app.get('/api/events/ticket', async (req, res) => {
  const a = await authUser(req, res); if (!a) return;
  try { res.json({ ticket: await createSseTicket(a.user.id) }); } catch (e) { sendError(res, e, 'Event ticket'); }
});
app.get('/api/events', async (req, res) => {
  try {
    let auth = null;
    if (req.query.ticket) auth = await consumeSseTicket(String(req.query.ticket));
    else auth = await authUser(req, res, false);
    if (!auth?.user) return res.status(401).json({ error: 'Not authenticated.', code: 'NOT_SIGNED_IN' });
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    clients.set(res, auth.user.id);
    broadcastClient(res, { type: 'connected' });
    const heartbeat = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch {} }, 25000);
    req.on('close', () => { clearInterval(heartbeat); clients.delete(res); });
  } catch (e) { sendError(res, e, 'Event stream'); }
});

app.get('/api/projects', async (req, res) => {
  const a = await authUser(req, res); if (!a) return;
  try {
    const list = await dbListProjects(a.user.id);
    res.json(list.map(p => ({ ...p, files: p.fileCount })));
  } catch (e) { sendError(res, e, 'List projects'); }
});
// Auth, rate limit and a job slot are checked before multer reads any of the upload.
app.post('/api/projects', ensureRequestProtection, (req, res, next) => {
  const len = Number(req.headers['content-length'] || 0);
  if (len && len > MAX_TOTAL_UPLOAD + 1024 * 1024) return res.status(413).json({ error: `Upload exceeds the ${Math.round(MAX_TOTAL_UPLOAD / 1024 / 1024)} MB total limit.`, code: 'UPLOAD_TOO_LARGE' });
  next();
}, requireUser, uploadLimit, heavyJob, upload.array('files', MAX_FILES), runJob(async (req, res) => {
  const a = req.auth;
  let workspace = null;
  // Runs before the response is sent, so the job (and its slot) is fully over when the client hears back.
  const removeUploadTemp = async () => {
    for (const file of req.files || []) await fs.rm(file.path, { force: true }).catch(() => {});
    if (workspace) await fs.rm(workspace, { recursive: true, force: true }).catch(() => {});
  };
  try {
    const files = req.files || [];
    if (!files.length) throw new AppError('NO_FILES', 'Choose at least one file.');
    const expected = parseUploadManifest(req.body.manifest);
    // Every file must land at its own relative path: a bad path or a second file with the same
    // path fails the upload instead of being skipped or silently overwriting the first.
    let total = 0;
    const invalid = [];
    const placed = new Map();
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'gpp-upload-'));
    const root = path.resolve(workspace);
    for (const file of files) {
      total += Number(file.size || 0);
      if (total > MAX_TOTAL_UPLOAD) throw new AppError('UPLOAD_TOO_LARGE', `Upload exceeds ${Math.round(MAX_TOTAL_UPLOAD / 1024 / 1024)} MB.`, { status: 413 });
      const rel = safeRelative(file.originalname);
      const target = rel ? path.resolve(root, rel) : null;
      if (!target || !target.startsWith(root + path.sep)) { invalid.push(String(file.originalname)); continue; }
      if (placed.has(rel)) throw new AppError('DUPLICATE_PATH', `Two uploaded files have the same path "${rel}". Nothing was stored.`, { status: 422 });
      placed.set(rel, Number(file.size || 0));
    }
    // A path cannot be both a file and a folder (x/a and x/a/b); one of the two would be lost.
    for (const rel of placed.keys()) {
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (placed.has(dir)) throw new AppError('PATH_CONFLICT', `"${dir}" is uploaded both as a file and as a folder containing "${rel}". Nothing was stored.`, { status: 422 });
      }
    }
    if (invalid.length) {
      throw new AppError('INVALID_PATH', `${invalid.length} file(s) have names that cannot be stored safely. Nothing was stored.`, { status: 422, details: { files: invalid.slice(0, 20) } });
    }
    if (expected) {
      const missing = [...expected].filter(([rel, size]) => placed.get(rel) !== size).map(([rel]) => rel);
      const unexpected = [...placed.keys()].filter(rel => !expected.has(rel));
      if (missing.length || unexpected.length) {
        throw new AppError('UPLOAD_INCOMPLETE', `Only ${expected.size - missing.length} of the ${expected.size} selected files arrived intact. Nothing was stored; try the upload again.`, {
          status: 422, details: { expected: expected.size, received: placed.size, missing: missing.slice(0, 20), unexpected: unexpected.slice(0, 20) }
        });
      }
    }
    for (const file of files) {
      const target = path.join(root, safeRelative(file.originalname));
      await fs.mkdir(path.dirname(target), { recursive: true });
      try {
        await fs.rename(file.path, target);
      } catch (e) {
        if (e.code === 'EXDEV') {
          await fs.copyFile(file.path, target);
          await fs.rm(file.path, { force: true });
        } else throw e;
      }
    }
    // Count all files including .git for display — matches what the user sees in their folder
    const uploadedCount = await countFiles(workspace, { includeGit: true, includeSkipped: true });
    // Count files excluding .git and skip dirs — what will actually be stored in the archive
    const storedCount = await countFiles(workspace, { includeGit: false, includeSkipped: false });
    console.log(`Upload complete: ${uploadedCount} total files (${storedCount} stored, ${uploadedCount - storedCount} excluded from .git/skip dirs) in workspace out of ${files.length} uploaded for project "${req.body.projectName || 'unnamed'}"`);
    const id = crypto.randomUUID();
    const first = files[0]?.originalname || 'project';
    const name = normalizeName(parseOptionalString(req.body.projectName, 'Project name') || first.split(/[\\/]/)[0]);
    const storagePath = `projects/${a.user.id}/${id}/working.tgz`;
    const project = { id, userId: a.user.id, name, createdAt: nowIso(), updatedAt: nowIso(), syncState: 'local', syncMessage: 'Stored in persistent cloud storage.', fileCount: uploadedCount, storagePath };
    // A project is only created once its files are verifiably in Storage; a project without a
    // stored copy would later push as an empty repository.
    await withProjectLock(id, async () => {
      let persisted;
      try {
        persisted = await persistWorkingTree(project, workspace);
        if (persisted.manifest.fileCount === 0) {
          throw new AppError('NOTHING_TO_STORE', `None of the ${uploadedCount} uploaded files can be stored because they are all inside .git or generated folders (${[...ARCHIVE_SKIP_NAMES].join(', ')}).`, { status: 422 });
        }
      } catch (e) {
        await storageRemove([storagePath, manifestPathFor(storagePath)]).catch(err => console.error(`Add project: cleanup failed: ${err.message}`));
        if (e instanceof AppError) throw e;
        throw new AppError('STORAGE_FAILED', 'The project could not be saved to cloud storage, so it was not added. Try again; if it keeps failing, the project may be over the storage size limit.', { status: 502, internal: `could not store ${uploadedCount} files: ${e.message}` });
      }
      project.storagePath = persisted.storagePath;
      try {
        await dbUpsertProject(project);
      } catch (e) {
        await storageRemove([storagePath, manifestPathFor(storagePath)]).catch(err => console.error(`Add project: cleanup failed: ${err.message}`));
        throw e;
      }
    });
    await removeUploadTemp();
    broadcast(a.user.id, { type: 'projects-changed', projectId: id });
    res.json({ ...project, files: project.fileCount });
  } catch (e) {
    await removeUploadTemp();
    // If the database is missing the change tracking columns, give a clear message
    if (e.message && (e.message.includes('last_github_change_at') || e.message.includes('last_local_change_at'))) {
      console.error('Add project failed: missing database columns. Run supabase/schema.sql to add them.');
      res.status(500).json({ error: 'Database schema is outdated. Please contact the admin to run the updated supabase/schema.sql.', code: 'SCHEMA_OUTDATED' });
    } else {
      sendError(res, e, 'Add project', 'The project could not be added.');
    }
  }
}));
app.delete('/api/projects/:id', ensureRequestProtection, async (req, res) => {
  const a = await authUser(req, res); if (!a) return;
  try {
    const project = await dbGetProject(parseProjectId(req.params.id));
    if (!project || String(project.userId) !== String(a.user.id)) return res.status(404).json({ error: 'Project not found.', code: 'PROJECT_NOT_FOUND' });
    let leftover = [];
    await withProjectLock(project.id, async () => {
      await evictEditorWorkspace(project.id);
      const snapshots = await queryOne('snapshots', db => db.from('snapshots').select('storage_path').eq('project_id', project.id));
      const branches = await dbListProjectBranches(project.id, a.user.id);
      // Rows go first: a failed row delete must never leave a project pointing at removed storage.
      if (snapshots?.length) await queryOne('snapshots', db => db.from('snapshots').delete().eq('project_id', project.id));
      await dbDeleteProject(project.id, a.user.id);
      const known = [project.storagePath, project.storagePath && manifestPathFor(project.storagePath), ...(branches || []).flatMap(x => [x.storage_path, manifestPathFor(x.storage_path)]), ...(snapshots || []).map(x => x.storage_path)].filter(Boolean);
      leftover = await removeProjectObjects(project, known);
    });
    broadcast(a.user.id, { type: 'projects-changed' });
    res.json({ ok: true, ...(leftover.length ? { warnings: ['The project was removed, but some of its cloud files could not be deleted. They will not be used again.'] } : {}) });
  } catch (e) { sendError(res, e, 'Remove project'); }
});
app.get('/api/projects/:id/history', async (req, res) => {
  const a = await authUser(req, res); if (!a) return;
  try {
    const project = await dbGetProject(parseProjectId(req.params.id));
    if (!project || String(project.userId) !== String(a.user.id)) return res.status(404).json({ error: 'Project not found.', code: 'PROJECT_NOT_FOUND' });
    res.json(await listSnapshots(project.id, a.user.id));
  } catch (e) { sendError(res, e, 'Project history'); }
});

// Re-read ownership and the storage pointer under the same lock as saves/pulls/pushes.
// A second tab or background pull must never silently replace a newer edit.
async function withOwnedWorkspace(user, projectId, fn) {
  return withProjectLock(projectId, async () => {
    const project = await dbGetProject(projectId);
    if (!project || String(project.userId) !== String(user.id)) throw new AppError('PROJECT_NOT_FOUND', 'Project not found.', { status: 404 });
    return withEditorWorkspace(project, dir => fn(project, dir));
  });
}

app.get('/api/projects/:id/files', requireUser, editorLimit, heavyJob, runJob(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const id = parseProjectId(req.params.id);
    const relative = parseEditorPath(req.query.path, { directory: true });
    const listing = await withOwnedWorkspace(req.auth.user, id, (_project, dir) => listEditorDirectory(dir, relative));
    res.json(listing);
  } catch (e) { sendError(res, e, 'Browse project files'); }
}));

app.get('/api/projects/:id/file', requireUser, editorLimit, heavyJob, runJob(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const id = parseProjectId(req.params.id);
    const relative = parseEditorPath(req.query.path);
    const file = await withOwnedWorkspace(req.auth.user, id, (_project, dir) => readEditorFile(dir, relative));
    res.json(file);
  } catch (e) { sendError(res, e, 'Read project file'); }
}));

app.post('/api/projects/:id/file', ensureRequestProtection, requireUser, editorLimit, heavyJob, runJob(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const id = parseProjectId(req.params.id);
    const edit = parseFileEdit(req.body);
    const result = await withProjectLock(id, async () => {
      const project = await dbGetProject(id);
      if (!project || String(project.userId) !== String(req.auth.user.id)) throw new AppError('PROJECT_NOT_FOUND', 'Project not found.', { status: 404 });
      return withWorkspace(project, async dir => {
        // Snapshot before changing the temporary workspace; a failed save keeps the stored copy.
        const current = await readEditorFile(dir, edit.path);
        if (current.sha !== edit.sha) throw new AppError('FILE_CHANGED', 'This file changed since you opened it. Copy your draft, then reopen the file to review the latest version.', { status: 409 });
        if (current.content === edit.content) return { ...current, changed: false };
        await snapshotProject(project, dir, 'before-editor-save');
        const file = await writeEditorFile(dir, edit);
        // Publish the new archive/manifest together by switching the row only after both verify.
        // In particular, do not overwrite working.tgz if its companion upload might still fail.
        const nextPath = `projects/${project.userId}/${id}/edits/${crypto.randomUUID()}/working.tgz`;
        let stored;
        let publishing = false;
        try {
          stored = await persistWorkingTree({ ...project, storagePath: nextPath }, dir);
          publishing = true;
          await dbUpsertProject({
            ...project, storagePath: stored.storagePath, fileCount: stored.manifest.fileCount,
            updatedAt: nowIso(), lastLocalChangeAt: nowIso(), syncState: 'local',
            syncMessage: 'Editor changes saved to the project workspace. Push Selected to publish them to GitHub.'
          });
        } catch (e) {
          // A lost database acknowledgement may still mean the pointer was switched. Only
          // delete staged bytes when we know the row is not using them.
          const recorded = publishing ? await dbGetProject(id).catch(() => null) : project;
          if (recorded && recorded.storagePath !== nextPath) {
            await supabase.storage.from(STORAGE_BUCKET).remove([nextPath, manifestPathFor(nextPath)]).catch(() => {});
          }
          throw e;
        }
        if (project.storagePath) {
          const { error } = await supabase.storage.from(STORAGE_BUCKET).remove([project.storagePath, manifestPathFor(project.storagePath)]).catch(error => ({ error }));
          if (error) console.warn(`Editor ${id}: superseded workspace cleanup failed.`);
        }
        return file;
      });
    });
    if (result.changed) broadcast(req.auth.user.id, { type: 'project-updated', projectId: id, reason: 'editor-save' });
    res.json(result);
  } catch (e) { sendError(res, e, 'Save project file', 'Your changes could not be saved. Keep your draft and try again.'); }
}));

app.get('/api/github/repos', async (req, res) => {
  const a = await authUser(req, res); if (!a) return;
  try {
    const token = await userToken(a.user);
    if (!token) throw new AppError('GITHUB_NOT_CONNECTED', 'Connect GitHub before listing repositories.', { status: 401 });
    const repos = [];
    for (let page = 1; ; page++) {
      const data = await githubFetch(`https://api.github.com/user/repos?per_page=100&sort=updated&page=${page}`, { headers: githubHeaders(token) });
      if (!Array.isArray(data)) throw new AppError('GITHUB_INVALID_RESPONSE', 'GitHub returned an invalid repository list.', { status: 502 });
      repos.push(...data);
      if (data.length < 100) break;
    }
    res.json(repos.filter(r => a.user.privateReposEnabled || !r.private).map(r => ({ id: r.id, name: r.name, full_name: r.full_name, private: r.private, clone_url: r.clone_url, default_branch: r.default_branch, html_url: r.html_url })));
  } catch (e) { sendError(res, e, 'List GitHub repositories'); }
});
async function listGitHubBranches(token, repo) {
  const branches = [];
  const [owner, name, ...extra] = String(repo.full_name || '').split('/');
  if (!owner || !name || extra.length) throw new AppError('GITHUB_INVALID_RESPONSE', 'GitHub returned an invalid repository name.', { status: 502 });
  for (let page = 1; ; page++) {
    const data = await githubFetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/branches?per_page=100&page=${page}`, { headers: githubHeaders(token) });
    if (!Array.isArray(data)) throw new AppError('GITHUB_INVALID_RESPONSE', 'GitHub returned an invalid branch list.', { status: 502 });
    for (const branch of data) {
      if (typeof branch.name !== 'string' || !/^[0-9a-f]{40,64}$/i.test(branch.commit?.sha || '')) {
        throw new AppError('GITHUB_INVALID_RESPONSE', 'GitHub returned invalid branch information.', { status: 502 });
      }
      branches.push({ name: branch.name, commitSha: branch.commit.sha });
    }
    if (data.length < 100) break;
  }
  return branches;
}
app.get('/api/github/branches', async (req, res) => {
  const a = await authUser(req, res); if (!a) return;
  try {
    const repoId = parseRepoId(req.query.repoId);
    if (!repoId) throw new AppError('INVALID_REPO_ID', 'Select a GitHub repository.');
    const token = await userToken(a.user);
    if (!token) throw new AppError('GITHUB_NOT_CONNECTED', 'Connect GitHub before listing branches.', { status: 401 });
    const repo = assertGitHubRepoAccess(a.user, await githubFetch(`https://api.github.com/repositories/${repoId}`, { headers: githubHeaders(token) }));
    res.json({ defaultBranch: repo.default_branch, branches: await listGitHubBranches(token, repo) });
  } catch (e) { sendError(res, e, 'List GitHub branches'); }
});
app.post('/api/agents/github-pusher', ensureRequestProtection, requireUser, agentLimit, async (req, res) => {
  const user = req.auth.user;
  if (!GROQ_API_KEY || /^YOUR_/i.test(GROQ_API_KEY.trim())) {
    return res.status(503).json({ error: 'The GitHub Pusher Agent needs a Groq API key in the server environment.', code: 'GROQ_AGENT_NOT_CONFIGURED' });
  }

  let projectId;
  let task;
  let session;
  let githubToken;
  let repoFullName;
  let branch;
  try {
    projectId = parseProjectId(req.body?.projectId);
    task = parseAgentTask(req.body?.task);
    const project = await dbGetProject(projectId);
    if (!project || String(project.userId) !== String(user.id)) {
      return res.status(404).json({ error: 'Project not found.', code: 'PROJECT_NOT_FOUND' });
    }
    if (!project.repoFullName) {
      return res.status(422).json({ error: 'Connect this project to GitHub before using the coding agent.', code: 'PROJECT_NOT_CONNECTED' });
    }
    githubToken = await userToken(user);
    if (!githubToken) throw new AppError('GITHUB_NOT_CONNECTED', 'Reconnect GitHub before using the coding agent.', { status: 401 });
    repoFullName = project.repoFullName;
    branch = project.branch || 'main';
    const [owner, repoName] = repoFullName.split('/');
    const repoInfo = await githubFetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`, { headers: githubHeaders(githubToken) });
    assertGitHubRepoAccess(user, repoInfo);
    session = buildGitHubPusherRequest({
      model: GROQ_AGENT_MODEL,
      githubToken,
      repoFullName,
      branch,
      task,
      permissions: req.body?.permissions
    });
  } catch (e) {
    return sendError(res, e, 'GitHub Pusher Agent request');
  }

  const disconnected = new AbortController();
  const deadline = AbortSignal.timeout(GROQ_AGENT_TIMEOUT_MS);
  const signal = AbortSignal.any([disconnected.signal, deadline]);
  res.setTimeout(GROQ_AGENT_TIMEOUT_MS);
  res.on('close', () => {
    if (!res.writableEnded) disconnected.abort();
  });

  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders();
  const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': keep-alive\n\n'); }, 15000);
  const sendAgentEvent = (type, payload = {}) => {
    if (res.destroyed || res.writableEnded) return;
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  };
  const sendAgentText = text => sendAgentEvent('response.output_text.delta', { delta: text });

  try {
    const github = (url, options = {}) => githubFetch(url, {
      ...options,
      signal,
      headers: { ...githubHeaders(githubToken), ...(options.headers || {}), ...(options.body ? { 'Content-Type': 'application/json' } : {}) }
    });
    const messages = [
      { role: 'system', content: session.instructions },
      { role: 'user', content: session.input }
    ];
    sendAgentEvent('response.created', { response: { status: 'in_progress' } });
    sendAgentText('Agent connected. Reviewing the selected repository and branch…\n');
    let completed = false;
    for (let turn = 0; turn < 12; turn++) {
      if (disconnected.signal.aborted) return;
      const upstream = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: session.model, messages, tools: session.tools, tool_choice: 'auto', parallel_tool_calls: true, max_completion_tokens: 8192 }),
        signal
      });
      const payload = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        const detail = payload?.error || payload;
        const code = typeof detail?.code === 'string' ? detail.code.slice(0, 120) : '';
        const message = typeof detail?.message === 'string' ? detail.message.replace(/[\r\n]+/g, ' ').slice(0, 500) : '';
        const status = upstream.status === 429 ? 429 : 502;
        const errorCode = status === 429 ? 'GROQ_AGENT_RATE_LIMITED' : 'GROQ_AGENT_FAILED';
        const errorMessage = status === 429 ? 'The Groq free-tier limit was reached. Try again after the limit resets.' : 'Groq could not complete the coding-agent request. Check the server logs for its upstream error.';
        console.warn(`Groq API rejected agent request: HTTP ${upstream.status}${code ? ` code=${code}` : ''}${message ? ` message=${message}` : ''}`);
        throw new AppError(errorCode, errorMessage, { status, internal: `Groq API returned HTTP ${upstream.status}${code ? ` code=${code}` : ''}${message ? ` message=${message}` : ''}.` });
      }
      const choice = payload?.choices?.[0];
      const assistant = choice?.message;
      if (!assistant || typeof assistant !== 'object') throw new AppError('GROQ_AGENT_INVALID_RESPONSE', 'Groq returned an unexpected coding-agent response.', { status: 502 });
      const toolCalls = Array.isArray(assistant.tool_calls) ? assistant.tool_calls : [];
      if (!toolCalls.length) {
        const answer = typeof assistant.content === 'string' ? assistant.content.trim() : '';
        if (answer) sendAgentText(`\n${answer}\n`);
        sendAgentEvent('response.completed', { response: { status: 'completed' } });
        completed = true;
        break;
      }
      messages.push({ role: 'assistant', content: assistant.content || null, tool_calls: toolCalls });
      const executeToolCall = async call => {
        if (disconnected.signal.aborted) return;
        const name = call?.function?.name;
        let result;
        try {
          const args = JSON.parse(call?.function?.arguments || '{}');
          if (name === 'list_repository_files') sendAgentText('Listing files…\n');
          else if (name === 'read_repository_file') sendAgentText('Reading repository files…\n');
          else if (name === 'propose_repository_changes') sendAgentText('Preparing a non-destructive change proposal…\n');
          else if (name === 'commit_repository_changes') sendAgentText('Reviewing and committing the permitted changes…\n');
          else if (name === 'create_repository_branch') sendAgentText('Creating the requested branch…\n');
          else if (name === 'run_repository_checks') sendAgentText('Dispatching the selected GitHub Actions workflow…\n');
          result = await executeGitHubPusherTool({ name, args, repoFullName, branch, permissions: session.permissions, github });
        } catch (error) {
          if (error?.code === 'MAIN_BRANCH_PUSH_DENIED') sendAgentText(`${error.message}\n`);
          result = { error: error instanceof AppError ? error.message : 'The GitHub tool request failed.' };
        }
        return { call, result };
      };
      const independentReads = toolCalls.length > 1 && toolCalls.every(call => call?.function?.name === 'read_repository_file');
      const toolResults = independentReads
        ? await Promise.all(toolCalls.map(executeToolCall))
        : await (async () => {
          const results = [];
          for (const call of toolCalls) results.push(await executeToolCall(call));
          return results;
        })();
      for (const item of toolResults) {
        if (!item) continue;
        messages.push({ role: 'tool', tool_call_id: String(item.call.id || ''), content: JSON.stringify(item.result) });
      }
    }
    if (!completed) throw new AppError('GROQ_AGENT_TURN_LIMIT', 'The coding agent reached its tool-call limit before finishing. Try a smaller task.', { status: 502 });
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch (e) {
    if (disconnected.signal.aborted || res.destroyed) return;
    const error = deadline.aborted ? new AppError('GROQ_AGENT_TIMEOUT', 'The coding agent timed out. Try again with a smaller task.', { status: 504 }) : e;
    console.error(`GitHub Pusher Agent failed for user ${user.id}: ${error.message}`);
    sendAgentEvent('response.failed', { error: { code: error.code || 'GROQ_AGENT_FAILED', message: error.message || 'The coding agent failed.' } });
    if (!res.destroyed && !res.writableEnded) res.end();
  } finally {
    clearInterval(heartbeat);
  }
});
app.post('/api/github/clone', ensureRequestProtection, requireUser, cloneLimit, heavyJob, runJob(async (req, res) => {
  res.setTimeout(600000);
  const user = req.auth.user;
  let workspace;
  let project;
  let projectSaved = false;
  const storedPaths = new Set();
  const branchRows = [];
  try {
    const repoId = parseRepoId(req.body?.repoId);
    if (!repoId) throw new AppError('INVALID_REPO_ID', 'Select a GitHub repository.');
    const token = await userToken(user);
    if (!token) throw new AppError('GITHUB_NOT_CONNECTED', 'Connect GitHub before cloning a repository.', { status: 401 });
    const repo = assertGitHubRepoAccess(user, await githubFetch(`https://api.github.com/repositories/${repoId}`, { headers: githubHeaders(token) }));
    const existing = (await dbListProjects(user.id)).find(p => String(p.repoId) === String(repo.id) || p.repoFullName?.toLowerCase() === repo.full_name.toLowerCase());
    if (existing) return res.json({ existing: true, project: { ...existing, files: existing.fileCount } });
    if (!repo.default_branch) throw new AppError('EMPTY_REPOSITORY', 'This repository has no default branch to clone.', { status: 422 });
    const allBranches = req.body?.allBranches === true;
    const branch = parseBranch(allBranches ? repo.default_branch : (req.body?.branch || repo.default_branch));
    const branches = await listGitHubBranches(token, repo);
    const defaultBranch = branches.find(item => item.name === repo.default_branch);
    if (!defaultBranch) throw new AppError('DEFAULT_BRANCH_NOT_FOUND', 'The repository default branch was not present in its active branch list.', { status: 502 });
    const selectedBranch = branches.find(item => item.name === branch);
    if (!selectedBranch) throw new AppError('BRANCH_NOT_FOUND', `Branch "${branch}" does not exist in ${repo.full_name}.`, { status: 404 });
    const cloneUrl = new URL(repo.clone_url);
    if (cloneUrl.protocol !== 'https:' || cloneUrl.hostname !== 'github.com' || cloneUrl.username || cloneUrl.password || !/^[^/]+\/[^/]+$/.test(repo.full_name)) {
      throw new AppError('INVALID_REPOSITORY_URL', 'GitHub returned an invalid clone URL.', { status: 502 });
    }
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'gpp-clone-'));
    const deadline = AbortSignal.timeout(JOB_TIMEOUT_MS);
    if (allBranches) {
      for (const item of branches) await runGit(workspace, ['check-ref-format', '--branch', item.name], {}, { signal: deadline });
      await runGit(workspace, ['clone', '--depth=1', '--no-checkout', '--no-single-branch', cloneUrl.href, '.'], gitAuthEnv(token), { signal: deadline });
    } else {
      await runGit(workspace, ['check-ref-format', '--branch', branch], {}, { signal: deadline });
      await runGit(workspace, ['clone', '--depth=1', '--single-branch', '--branch', branch, cloneUrl.href, '.'], gitAuthEnv(token), { signal: deadline });
    }
    const now = nowIso();
    const id = crypto.randomUUID();
    const projectRoot = `projects/${user.id}/${id}`;
    const archivePath = name => name === repo.default_branch
      ? `${projectRoot}/working.tgz`
      : `${projectRoot}/branches/${crypto.createHash('sha256').update(name).digest('hex')}.tgz`;
    const activeBranch = allBranches ? repo.default_branch : branch;
    const storagePath = archivePath(activeBranch);
    project = {
      id, userId: user.id, name: normalizeName(repo.name), createdAt: now, updatedAt: now,
      syncState: 'synced', syncMessage: 'Cloned from GitHub.', repoId: String(repo.id),
      repoFullName: repo.full_name, repoUrl: repo.html_url, remoteUrl: cloneUrl.href, branch: activeBranch,
      lastPulledCommit: null, lastCheckedAt: now, lastGithubChangeAt: now,
      fileCount: 0, storagePath
    };
    const importedBranches = allBranches ? branches : [selectedBranch];
    let totalBytes = 0;
    for (const item of importedBranches) {
      const branchName = parseBranch(item.name);
      const ref = `refs/remotes/origin/${branchName}`;
      if (allBranches) {
        await runGit(workspace, ['clean', '-fdx'], {}, { signal: deadline });
        await runGit(workspace, ['checkout', '--force', '--detach', ref], {}, { signal: deadline });
      }
      const { stdout } = await runGit(workspace, ['rev-parse', 'HEAD'], {}, { signal: deadline });
      const head = stdout.trim();
      if (!/^[0-9a-f]{40,64}$/i.test(head) || head !== item.commitSha) {
        throw new AppError('BRANCH_MOVED', `Branch "${branchName}" changed on GitHub while it was being cloned. Retry the clone to import a consistent branch.`, { status: 409 });
      }
      const branchStoragePath = archivePath(branchName);
      storedPaths.add(branchStoragePath);
      storedPaths.add(manifestPathFor(branchStoragePath));
      const persisted = await persistWorkingTree({ ...project, branch: branchName, storagePath: branchStoragePath }, workspace);
      totalBytes += persisted.manifest.totalBytes;
      if (totalBytes > MAX_EXTRACTED_BYTES) throw new AppError('CLONE_ALL_TOO_LARGE', `The active branches together exceed the ${Math.round(MAX_EXTRACTED_BYTES / 1024 / 1024)} MB total import limit. Clone one branch at a time instead.`, { status: 413 });
      branchRows.push({
        projectId: id, userId: user.id, branch: branchName,
        commitSha: head, storagePath: branchStoragePath
      });
      if (branchName === activeBranch) {
        project.lastPulledCommit = head;
        project.fileCount = persisted.manifest.fileCount;
      }
    }
    await dbUpsertProject(project);
    for (const row of branchRows) await dbUpsertProjectBranch(row);
    projectSaved = true;
    broadcast(user.id, { type: 'projects-changed', projectId: id });
    res.json({ existing: false, importedBranches: importedBranches.length, project: { ...project, files: project.fileCount } });
  } catch (e) {
    let projectRemoved = true;
    if (project && !projectSaved) {
      try { await dbDeleteProject(project.id, user.id); }
      catch (cleanupError) {
        projectRemoved = false;
        console.error(`Clone ${project.repoFullName}: project cleanup failed: ${cleanupError.message}`);
      }
    }
    if (!projectSaved && projectRemoved && storedPaths.size) await storageRemove([...storedPaths]).catch(cleanupError => console.error(`Clone ${project?.repoFullName}: storage cleanup failed: ${cleanupError.message}`));
    sendError(res, e, `Clone GitHub repository${project?.repoFullName ? ` ${project.repoFullName}` : ''}`, 'The repository could not be cloned into your app.');
  } finally {
    if (workspace) await fs.rm(workspace, { recursive: true, force: true }).catch(error => console.error(`GitHub clone workspace cleanup failed: ${error.message}`));
  }
}));
app.post('/api/github/switch-branch', ensureRequestProtection, requireUser, cloneLimit, heavyJob, runJob(async (req, res) => {
  res.setTimeout(600000);
  const user = req.auth.user;
  let workspace;
  let nextStoragePath;
  let project;
  try {
    const projectId = parseProjectId(req.body?.projectId);
    const branch = parseBranch(req.body?.branch);
    await withProjectLock(projectId, async () => {
      project = await dbGetProject(projectId);
      if (!project || String(project.userId) !== String(user.id)) throw new AppError('PROJECT_NOT_FOUND', 'Project not found.', { status: 404 });
      if (!project.repoId || !project.repoFullName) throw new AppError('PROJECT_NOT_CONNECTED', 'Connect this project to a GitHub repository before switching branches.', { status: 400 });
      if (branch === project.branch) {
        return;
      }
      const token = await userToken(user);
      if (!token) throw new AppError('GITHUB_NOT_CONNECTED', 'Connect GitHub before switching branches.', { status: 401 });
      const repo = assertGitHubRepoAccess(user, await githubFetch(`https://api.github.com/repositories/${project.repoId}`, { headers: githubHeaders(token) }));
      if (repo.full_name.toLowerCase() !== project.repoFullName.toLowerCase()) throw new AppError('PROJECT_REPOSITORY_MISMATCH', 'The linked GitHub repository no longer matches this project.', { status: 409 });
      const branches = await listGitHubBranches(token, repo);
      const branchInfo = branches.find(item => item.name === branch);
      if (!branchInfo) throw new AppError('BRANCH_NOT_FOUND', `Branch "${branch}" does not exist in ${repo.full_name}.`, { status: 404 });
      await withWorkspace(project, dir => snapshotProject(project, dir, `before-branch-${normalizeName(branch)}`));
      const knownCommit = lastKnownCommit(project);
      if (knownCommit && project.storagePath) {
        await dbUpsertProjectBranch({
          projectId, userId: user.id, branch: project.branch,
          commitSha: knownCommit, storagePath: project.storagePath
        });
      }
      const cached = await dbGetProjectBranch(project.id, user.id, branch);
      let cachedFileCount = 0;
      let useCache = Boolean(cached && cached.commit_sha === branchInfo.commitSha);
      if (useCache) {
        workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'gpp-branch-'));
        try {
          const manifest = await loadManifest(cached.storage_path);
          await extractArchive(await storageDownload(cached.storage_path), workspace);
          const verified = await verifyRestoredWorkspace(workspace, manifest);
          cachedFileCount = verified.fileCount;
        } catch (error) {
          console.warn(`Branch switch ${project.id}: cached ${branch} archive unavailable; fetching from GitHub (${error.message}).`);
          await fs.rm(workspace, { recursive: true, force: true }).catch(cleanupError => console.error(`Branch switch workspace cleanup failed: ${cleanupError.message}`));
          workspace = null;
          useCache = false;
        }
      }
      const deadline = AbortSignal.timeout(JOB_TIMEOUT_MS);
      const cloneUrl = new URL(repo.clone_url);
      if (cloneUrl.protocol !== 'https:' || cloneUrl.hostname !== 'github.com') throw new AppError('INVALID_REPOSITORY_URL', 'GitHub returned an invalid clone URL.', { status: 502 });
      let head = branchInfo.commitSha;
      if (!useCache) {
        workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'gpp-branch-'));
        await runGit(workspace, ['check-ref-format', '--branch', branch], {}, { signal: deadline });
        await runGit(workspace, ['clone', '--depth=1', '--single-branch', '--branch', branch, cloneUrl.href, '.'], gitAuthEnv(token), { signal: deadline });
        const result = await runGit(workspace, ['rev-parse', 'HEAD'], {}, { signal: deadline });
        head = result.stdout.trim();
        if (!/^[0-9a-f]{40,64}$/i.test(head) || head !== branchInfo.commitSha) {
          throw new AppError('BRANCH_MOVED', `Branch "${branch}" changed on GitHub while it was being switched. Retry the operation.`, { status: 409 });
        }
        nextStoragePath = `projects/${user.id}/${project.id}/branches/${crypto.createHash('sha256').update(branch).digest('hex')}.tgz`;
        await persistWorkingTree({ ...project, branch, storagePath: nextStoragePath }, workspace);
      }
      const branchStoragePath = useCache ? cached.storage_path : nextStoragePath;
      const now = nowIso();
      const updated = {
        ...project, branch, storagePath: branchStoragePath, fileCount: useCache ? cachedFileCount : await countFiles(workspace, { includeGit: false, includeSkipped: false }),
        syncState: 'synced', syncMessage: `Switched to ${branch}.`, lastPulledCommit: head,
        lastSyncAt: now, lastCheckedAt: now, lastGithubChangeAt: now, updatedAt: now
      };
      await dbUpsertProject(updated);
      nextStoragePath = null;
      project = updated;
      if (!useCache) {
        try { await dbUpsertProjectBranch({ projectId, userId: user.id, branch, commitSha: head, storagePath: branchStoragePath }); }
        catch (error) { console.error(`Branch switch ${project.id}: branch cache could not be recorded: ${error.message}`); }
      }
      broadcast(user.id, { type: 'project-updated', projectId, reason: 'branch-switch' });
    });
    res.json({ project: { ...project, files: project.fileCount } });
  } catch (e) {
    if (nextStoragePath) await storageRemove([nextStoragePath, manifestPathFor(nextStoragePath)]).catch(error => console.error(`Branch switch archive cleanup failed: ${error.message}`));
    sendError(res, e, 'Switch GitHub branch');
  } finally {
    if (workspace) await fs.rm(workspace, { recursive: true, force: true }).catch(error => console.error(`Branch switch workspace cleanup failed: ${error.message}`));
  }
}));
app.post('/api/github/fetch', ensureRequestProtection, requireUser, fetchLimit, heavyJob, runJob(async (req, res) => {
  res.setTimeout(600000); // 10 minutes for large project fetch
  const a = req.auth;
  let projectId;
  try {
    projectId = parseProjectId(req.body?.projectId);
    const project = await dbGetProject(projectId);
    if (!project || String(project.userId) !== String(a.user.id)) return res.status(404).json({ error: 'Project not found.', code: 'PROJECT_NOT_FOUND' });
    if (!project.repoFullName) return res.status(400).json({ error: 'Project is not connected to a GitHub repository. Push it first.', code: 'PROJECT_NOT_CONNECTED' });
    console.log(`Manual fetch requested for project ${project.id} (${project.repoFullName}, branch: ${project.branch || 'main'})`);
    await syncProjectForUser(a.user, project);
    const updated = await dbGetProject(projectId);
    console.log(`Fetch completed for project ${project.id}, sync state: ${updated?.syncState}, message: ${updated?.syncMessage}`);
    res.json({ ok: true, project: { ...updated, files: updated?.fileCount } });
  } catch (e) {
    sendError(res, e, `Fetch for project ${projectId}`, 'Fetch failed.');
  }
}));
// Validates every push input up front; the returned values are the only ones used afterwards.
async function parsePushRequest(body = {}) {
  const input = {
    projectId: parseProjectId(body.projectId),
    repoId: parseRepoId(body.repoId),
    repoName: parseOptionalString(body.repoName, 'Repository name', { max: 100 }),
    visibility: parseEnum(body.visibility, 'Visibility', ['private', 'public'], 'private'),
    commitMessage: parseCommitMessage(body.commitMessage),
    branch: parseBranch(body.branch),
    conflictResolution: parseEnum(body.conflictResolution, 'Conflict resolution', ['keep-local'], null)
  };
  try {
    await runGit(os.tmpdir(), ['check-ref-format', '--branch', input.branch]);
  } catch {
    throw new AppError('INVALID_BRANCH', `"${input.branch}" is not a valid branch name.`);
  }
  return input;
}
const repoPath = fullName => String(fullName).split('/').map(encodeURIComponent).join('/');
const SAFE_WARNING = {
  beforeSnapshot: 'The before-push snapshot could not be saved.',
  afterSnapshot: 'The after-push snapshot could not be saved.',
  cloudCopy: 'The cloud copy of the project could not be updated; the next push will start from the previous copy.',
  record: 'The project record could not be updated.'
};

app.post('/api/github/push', ensureRequestProtection, requireUser, pushLimit, heavyJob, runJob(async (req, res) => {
  res.setTimeout(600000); // 10 minutes for large project pushes
  const a = req.auth;
  let input;
  try {
    input = await parsePushRequest(req.body);
  } catch (e) { return sendError(res, e, 'Push request'); }
  const { projectId, repoId, repoName, visibility, branch, conflictResolution, commitMessage } = input;
  let project;
  try {
    project = await dbGetProject(projectId);
    if (!project || String(project.userId) !== String(a.user.id)) return res.status(404).json({ error: 'Project not found.', code: 'PROJECT_NOT_FOUND' });
    // Checked before any heavy work so a bad name is a quick 400.
    if (!repoId) assertRepoName(normalizeName(repoName || project.name));
    if (!repoId && visibility === 'private' && a.user.privateReposEnabled !== true) {
      return res.status(403).json({ error: 'Grant private repository access from My GitHub Projects before creating a private repository.', code: 'PRIVATE_REPO_PERMISSION_REQUIRED' });
    }
    const token = await userToken(a.user);
    if (!token) throw new PushError('GITHUB_NOT_CONNECTED', 'Connect GitHub before pushing.', { status: 401 });
    const github = (url, options = {}) => githubFetch(url, { ...options, headers: { ...githubHeaders(token), ...(options.headers || {}) } });
    const pushBranch = `github-pusher/${new Date().toISOString().replace(/[-:.TZ]/g, '')}-${crypto.randomUUID().slice(0, 8)}`;
    const cancellation = new AbortController();
    res.on('close', () => { if (!res.writableEnded) cancellation.abort(); });
    if (res.destroyed) cancellation.abort();
    const deadline = AbortSignal.any([AbortSignal.timeout(JOB_TIMEOUT_MS), cancellation.signal]);
    let result;
    await withProjectLock(project.id, async () => {
      project = await dbGetProject(projectId);
      if (!project || String(project.userId) !== String(a.user.id)) throw new AppError('PROJECT_NOT_FOUND', 'Project not found.', { status: 404 });
      result = await performPush({
        project,
        branch: pushBranch,
        baseBranch: branch,
        keepLocalOnConflict: conflictResolution === 'keep-local',
        message: commitMessage ?? `Sync from ${APP_NAME} ${nowIso()}`,
        deps: {
          withWorkspace,
          prepareGit: ensureGit,
          log: line => console.log(`Push ${project.id}: ${line}`),
          // Called only after the workspace has been restored and verified.
          async resolveRepo() {
            if (repoId) return { repo: assertGitHubRepoAccess(a.user, await github(`https://api.github.com/repositories/${repoId}`)), created: false };
            const name = normalizeName(repoName || project.name);
            let scopes = null;
            const login = (await github('https://api.github.com/user', { onResponse: r => { scopes = r.headers.get('x-oauth-scopes'); } })).login;
            try {
              return { repo: assertGitHubRepoAccess(a.user, await github(`https://api.github.com/repos/${encodeURIComponent(login)}/${encodeURIComponent(name)}`)), created: false };
            } catch (e) {
              if (e.status !== 404) throw e;
            }
            const repo = await github('https://api.github.com/user/repos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, private: visibility !== 'public', auto_init: true }) });
            // Without delete_repo a failed first push leaves this repository in place, linked to the project.
            return { repo, created: true, canCleanup: tokenCanDeleteRepos(scopes) !== false };
          },
          async ensureBaseBranch(repo, targetBranch) {
            const apiBase = `https://api.github.com/repos/${repoPath(repo.full_name)}`;
            const branchUrl = `${apiBase}/branches/${encodeURIComponent(targetBranch)}`;
            try {
              const existing = await github(branchUrl);
              if (!/^[0-9a-f]{40,64}$/i.test(existing?.commit?.sha || '')) {
                throw new AppError('GITHUB_INVALID_RESPONSE', 'GitHub did not return the selected branch head.', { status: 502 });
              }
              return;
            } catch (e) {
              if (e.status !== 404) throw e;
            }
            const defaultBranch = parseBranch(repo.default_branch || 'main');
            if (defaultBranch === targetBranch) {
              throw new AppError('GITHUB_NO_BASE_BRANCH', 'The selected target branch does not exist and the repository has no default branch to start it from.', { status: 409 });
            }
            const defaultRef = await github(`${apiBase}/branches/${encodeURIComponent(defaultBranch)}`);
            const defaultSha = defaultRef?.commit?.sha;
            if (typeof defaultSha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(defaultSha)) {
              throw new AppError('GITHUB_INVALID_RESPONSE', 'GitHub did not return the repository default branch head.', { status: 502 });
            }
            try {
              await github(`${apiBase}/git/refs`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ref: `refs/heads/${targetBranch}`, sha: defaultSha })
              });
            } catch (e) {
              if (e.status !== 422) throw e;
              // A concurrent push may have created the requested target branch first.
              const racedBranch = await github(branchUrl);
              if (!/^[0-9a-f]{40,64}$/i.test(racedBranch?.commit?.sha || '')) throw e;
            }
          },
          // Deletes only a repository that still has no branches, i.e. nothing ever landed in it.
          async deleteRepo(repo) {
            const branches = await github(`https://api.github.com/repos/${repoPath(repo.full_name)}/branches?per_page=1`);
            if (Array.isArray(branches) && branches.length) throw new Error('repository is not empty; leaving it in place');
            await github(`https://api.github.com/repos/${repoPath(repo.full_name)}`, { method: 'DELETE' });
          },
          gitFor: (dir, fn) => withGitAuth(token, env => fn((args, opts) => runGit(dir, args, env, { ...opts, signal: deadline }))),
          checkGitAuth: dir => withGitAuth(token, env => checkGitCredentials((cwd, args, e, opts) => runGit(cwd, args, e, { ...opts, signal: deadline }), dir, env, token)),
          async remoteTreeCount(repo, sha) {
            if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new AppError('VERIFY_FAILED', 'Push finished but the commit id could not be verified.', { status: 502 });
            const tree = await github(`https://api.github.com/repos/${repoPath(repo.full_name)}/git/trees/${sha}?recursive=1`);
            return { count: (tree.tree || []).filter(entry => entry.type !== 'tree').length, truncated: Boolean(tree.truncated) };
          },
          async beforePush(dir) {
            const warnings = [];
            await snapshotProject(project, dir, 'before-push').catch(e => { console.error(`Push ${project.id}: before-push snapshot: ${e.message}`); warnings.push(SAFE_WARNING.beforeSnapshot); });
            return warnings;
          },
          // The push already landed; anything that fails here is reported as a warning, never hidden.
          async afterPush(dir, repo, outcome, earlierWarnings) {
            const warnings = [];
            const updated = {
              ...project, repoId: repo.id, repoFullName: repo.full_name, repoUrl: repo.html_url, remoteUrl: repo.clone_url, branch,
              lastPushedAt: nowIso(), lastPushedCommit: outcome.baseCommit || outcome.commit, syncState: 'synced', lastLocalChangeAt: nowIso()
            };
            await snapshotProject(updated, dir, 'after-push').catch(e => { console.error(`Push ${project.id}: after-push snapshot: ${e.message}`); warnings.push(SAFE_WARNING.afterSnapshot); });
            try {
              const persisted = await persistWorkingTree(updated, dir);
              updated.storagePath = persisted.storagePath;
              updated.fileCount = persisted.manifest.fileCount;
            } catch (e) {
              console.error(`Push ${project.id}: cloud copy: ${e.message}`);
              warnings.push(SAFE_WARNING.cloudCopy);
            }
            const summary = outcome.outcome === 'no-changes' ? 'Already up to date: GitHub has the same files.' : `Pushed ${outcome.fileCount} files to ${outcome.branch} (commit ${outcome.commit.slice(0, 7)}).`;
            const specialNote = outcome.special.length ? `${outcome.special.length} symbolic link(s) or submodule(s) on GitHub are not copied into this project and were left unchanged.` : '';
            updated.syncMessage = [summary, specialNote, ...earlierWarnings, ...warnings].filter(Boolean).join(' ');
            if (earlierWarnings.length || warnings.length) updated.syncState = 'warning';
            try {
              await dbUpsertProject(updated);
            } catch (e) {
              console.error(`Push ${project.id}: project record: ${e.message}`);
              warnings.push(SAFE_WARNING.record);
            }
            Object.assign(project, updated);
            return warnings;
          }
        }
      });
    });
    let pullRequest = null;
    let pullRequestError = null;
    if (result.outcome === 'pushed') {
      try {
        pullRequest = await github(`https://api.github.com/repos/${repoPath(result.repo.full_name)}/pulls`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: (commitMessage || `Sync from ${APP_NAME}`).replace(/[\r\n]+/g, ' ').trim().slice(0, 250),
            head: `${result.repo.full_name.split('/')[0]}:${result.branch}`,
            base: branch,
            body: `Changes from GitHub Pusher are ready for review.\n\nSource branch: \`${result.branch}\`\nTarget branch: \`${branch}\``
          })
        });
        if (typeof pullRequest?.html_url !== 'string' || !/^https:\/\/github\.com\//.test(pullRequest.html_url)) {
          throw new AppError('GITHUB_INVALID_RESPONSE', 'GitHub did not return the pull request URL.', { status: 502 });
        }
      } catch (e) {
        pullRequestError = e instanceof AppError
          ? e.message
          : 'GitHub accepted the push, but the pull request could not be created.';
        console.error(`Push ${projectId}: branch ${result.branch} was pushed, but pull request creation failed: ${e.message}`);
        const warning = `Branch ${result.branch} was pushed, but its pull request could not be created: ${pullRequestError}`;
        project.syncState = 'warning';
        project.syncMessage = [project.syncMessage, warning].filter(Boolean).join(' ');
        await dbUpsertProject(project).catch(err => console.error(`Push ${projectId}: could not save pull request warning: ${err.message}`));
      }
    }
    broadcast(a.user.id, { type: 'project-updated', projectId: project.id, reason: 'push' });
    res.json({
      ok: true,
      outcome: result.outcome,
      commit: result.commit,
      branch: result.branch,
      baseBranch: branch,
      pullRequest: pullRequest ? { number: pullRequest.number, html_url: pullRequest.html_url, title: pullRequest.title } : null,
      pullRequestError,
      created: result.created,
      restoredFromGitHub: result.restored.length,
      overwritten: result.overwritten,
      skippedSpecial: result.special,
      warnings: result.warnings,
      repo: { full_name: result.repo.full_name, html_url: result.repo.html_url },
      project: { ...project, files: project.fileCount }
    });
  } catch (e) {
    const { status, body } = errorResponse(e, { context: `Push for project ${projectId}`, fallback: 'Push failed because of a server error.' });
    if (e.details?.cleanup) body.error = `${body.error} ${e.details.cleanup}`;
    // A repository this push created and left in place is linked to the project, so it shows up
    // and the next push fills it instead of creating another one.
    const kept = e.details?.createdRepo;
    if (project && kept) {
      await updateProject(projectId, a.user.id, { repoId: kept.id, repoFullName: kept.full_name, repoUrl: kept.html_url, remoteUrl: kept.clone_url, branch })
        .catch(err => console.error(`Push ${projectId}: could not link created repository: ${err.message}`));
    }
    if (project) {
      await updateProject(projectId, a.user.id, { syncState: e.code === 'CONFLICT' ? 'conflict' : 'error', syncMessage: body.error })
        .catch(err => console.error(`Push ${projectId}: could not record failure: ${err.message}`));
    }
    res.status(status).json(body);
  }
}));

async function syncArchivedBranches(user, project, repo, token, activeBranch, branches) {
  const cachedBranches = await dbListProjectBranches(project.id, user.id);
  const cachedByName = new Map((cachedBranches || []).map(item => [item.branch_name, item]));
  const cloneUrl = new URL(repo.clone_url);
  if (cloneUrl.protocol !== 'https:' || cloneUrl.hostname !== 'github.com' || cloneUrl.username || cloneUrl.password) {
    throw new AppError('INVALID_REPOSITORY_URL', 'GitHub returned an invalid clone URL.', { status: 502 });
  }
  const deadline = AbortSignal.timeout(JOB_TIMEOUT_MS);
  const result = { imported: [], updated: [], conflicts: [] };
  for (const item of branches) {
    const branch = parseBranch(item.name);
    if (branch === activeBranch) continue;
    const cached = cachedByName.get(branch);
    if (cached?.commit_sha === item.commitSha) continue;
    const storagePath = cached?.storage_path
      || `projects/${user.id}/${project.id}/branches/${crypto.createHash('sha256').update(branch).digest('hex')}.tgz`;
    if (!cached) {
      const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'gpp-auto-branch-'));
      let archivePublished = false;
      try {
        await runGit(workspace, ['check-ref-format', '--branch', branch], {}, { signal: deadline });
        await runGit(workspace, ['clone', '--depth=1', '--single-branch', '--branch', branch, cloneUrl.href, '.'], gitAuthEnv(token), { signal: deadline });
        const head = (await runGit(workspace, ['rev-parse', 'HEAD'], {}, { signal: deadline })).stdout.trim();
        if (!/^[0-9a-f]{40,64}$/i.test(head) || head !== item.commitSha) {
          throw new AppError('BRANCH_MOVED', `Branch "${branch}" changed on GitHub while it was being imported. It will be checked again automatically.`, { status: 409 });
        }
        await persistWorkingTree({ ...project, branch, storagePath }, workspace);
        archivePublished = true;
        await dbUpsertProjectBranch({ projectId: project.id, userId: user.id, branch, commitSha: head, storagePath });
        result.imported.push(branch);
      } catch (error) {
        if (archivePublished) await storageRemove([storagePath, manifestPathFor(storagePath)]).catch(cleanupError => console.error(`Branch import archive cleanup failed: ${cleanupError.message}`));
        throw error;
      } finally {
        await fs.rm(workspace, { recursive: true, force: true }).catch(error => console.error(`Branch import workspace cleanup failed: ${error.message}`));
      }
      continue;
    }
    const branchProject = { ...project, branch, storagePath: cached.storage_path };
    const outcome = await withWorkspace(branchProject, async dir => {
      await ensureGit(dir, cloneUrl.href);
      const plan = await withGitAuth(token, env => planPull({
        git: (args, opts) => runGit(dir, args, env, { ...opts, signal: deadline }),
        dir, branch, knownCommit: cached.commit_sha,
        beforeApply: () => snapshotProject(branchProject, dir, `before-github-sync-${normalizeName(branch)}`)
      }));
      if (plan.action !== 'pulled') return plan;
      const nextStoragePath = `projects/${user.id}/${project.id}/branches/${crypto.createHash('sha256').update(branch).digest('hex')}/${crypto.randomUUID()}.tgz`;
      try {
        const persisted = await persistWorkingTree({ ...branchProject, storagePath: nextStoragePath }, dir);
        await dbUpsertProjectBranch({
          projectId: project.id, userId: user.id, branch, commitSha: plan.remote,
          storagePath: persisted.storagePath
        });
      } catch (error) {
        await storageRemove([nextStoragePath, manifestPathFor(nextStoragePath)]).catch(cleanupError => console.error(`Branch sync archive cleanup failed: ${cleanupError.message}`));
        throw error;
      }
      if (cached.storage_path !== persisted.storagePath) {
        await storageRemove([cached.storage_path, manifestPathFor(cached.storage_path)])
          .catch(error => console.error(`Branch sync superseded archive cleanup failed: ${error.message}`));
      }
      return plan;
    });
    if (outcome.action === 'pulled') result.updated.push(branch);
    else if (outcome.action === 'conflict') result.conflicts.push(branch);
  }
  return result;
}

async function syncProjectForUser(user, project, { background = false, branchLists } = {}) {
  if (!project.repoFullName) return;
  await withProjectLock(project.id, async () => {
    project = await dbGetProject(project.id);
    if (!project || String(project.userId) !== String(user.id)) return;
    const token = await userToken(user);
    if (!token) return;
    try {
      const repo = await githubFetch(`https://api.github.com/repos/${repoPath(project.repoFullName)}`, { headers: githubHeaders(token) });
      assertGitHubRepoAccess(user, repo);
      const branch = project.branch || repo.default_branch || 'main';
      if (branch !== project.branch) {
        await updateProject(project.id, user.id, { branch });
        project.branch = branch;
      }
      const cacheKey = `${user.id}:${repo.id}`;
      let branches = branchLists?.get(cacheKey);
      if (!branches) {
        branches = await listGitHubBranches(token, repo);
        branchLists?.set(cacheKey, branches);
      }
      const archived = await syncArchivedBranches(user, project, repo, token, branch, branches);
      let activeConflict = false;
      // On routine polling, inspect the remote ref before downloading / verifying a large
      // cloud archive and starting Git. A manual Fetch Changes still performs the full check.
      let skipActiveSync = false;
      if (background && project.storagePath && ['synced', 'local'].includes(project.syncState)) {
        const known = lastKnownCommit(project);
        if (known && /^[0-9a-f]{40,64}$/.test(known)) {
          try {
            const ref = await githubFetch(
              remoteRefUrl(project.repoFullName, branch),
              { headers: githubHeaders(token) }
            );
            if (remoteMatchesKnownCommit(ref, known)) skipActiveSync = true;
          } catch (error) {
            // A ref check can be unavailable even while git fetch works (or the ref
            // was removed). Fall back to the existing verified sync, never assume equal.
            console.warn(`Sync ${project.id}: remote preflight unavailable (${error.code || error.message}); checking with Git.`);
          }
        }
      }
      if (!skipActiveSync) await withWorkspace(project, async dir => {
        await ensureGit(dir, project.remoteUrl);
        // Pull only when the stored copy is unchanged since the last push/pull; never merge over local edits.
        const deadline = AbortSignal.timeout(JOB_TIMEOUT_MS);
        const plan = await withGitAuth(token, env => planPull({
          git: (args, opts) => runGit(dir, args, env, { ...opts, signal: deadline }),
          dir, branch, knownCommit: lastKnownCommit(project),
          beforeApply: () => snapshotProject(project, dir, `before-github-sync-${normalizeName(branch)}`)
        }));
        if (plan.action === 'none') {
          if (plan.reason === 'remote-branch-missing') throw new AppError('BRANCH_MISSING', `Branch ${branch} no longer exists on GitHub.`);
          return;
        }
        if (plan.action === 'conflict') {
          activeConflict = true;
          if (project.syncState === 'conflict' && project.syncMessage === plan.reason) return; // already reported
          await updateProject(project.id, user.id, { syncState: 'conflict', syncMessage: plan.reason, lastCheckedAt: nowIso(), lastGithubChangeAt: nowIso() });
          broadcast(user.id, { type: 'sync-conflict', projectId: project.id });
          return;
        }
        // The pull is only real once the cloud copy holds it; a failed upload is an error, not a footnote.
        const persisted = await persistWorkingTree(project, dir);
        const specialNote = plan.special.length ? ` ${plan.special.length} symbolic link(s) or submodule(s) on GitHub were not copied into the project.` : '';
        await updateProject(project.id, user.id, { storagePath: persisted.storagePath, fileCount: persisted.manifest.fileCount, syncState: 'synced', syncMessage: `Remote changes pulled automatically.${specialNote}`, lastSyncAt: nowIso(), lastPulledCommit: plan.remote, lastCheckedAt: nowIso(), lastGithubChangeAt: nowIso() });
        await dbUpsertProjectBranch({ projectId: project.id, userId: user.id, branch, commitSha: plan.remote, storagePath: persisted.storagePath });
        broadcast(user.id, { type: 'project-updated', projectId: project.id, reason: 'github-pull' });
      });
      const branchChangeCount = archived.imported.length + archived.updated.length;
      if (archived.conflicts.length || branchChangeCount) {
        const now = nowIso();
        const conflictMessage = `GitHub updates on ${archived.conflicts.join(', ')} were not applied because those branches contain local edits.`;
        const patch = {
          lastCheckedAt: now,
          ...(branchChangeCount || archived.conflicts.length ? { lastGithubChangeAt: now } : {}),
          ...(archived.conflicts.length
            ? { syncState: 'conflict', syncMessage: conflictMessage }
            : !activeConflict ? {
              syncState: 'synced',
              syncMessage: [
                archived.imported.length ? `Imported new branch${archived.imported.length === 1 ? '' : 'es'}: ${archived.imported.join(', ')}.` : '',
                archived.updated.length ? `Updated branch${archived.updated.length === 1 ? '' : 'es'}: ${archived.updated.join(', ')}.` : ''
              ].filter(Boolean).join(' ')
            } : {})
        };
        const current = await dbGetProject(project.id);
        const conflictChanged = archived.conflicts.length
          && (current?.syncState !== 'conflict' || current?.syncMessage !== conflictMessage);
        if (branchChangeCount || conflictChanged) {
          await updateProject(project.id, user.id, patch);
          broadcast(user.id, { type: conflictChanged ? 'sync-conflict' : 'project-updated', projectId: project.id, reason: 'github-branches' });
        }
      }
    } catch (e) {
      // A stable, client-safe message (no per-error ref) so a repeating failure is reported once.
      const message = e instanceof AppError ? e.message.replace(' Nothing was sent to GitHub.', '') : 'Automatic sync failed because of a server error.';
      console.error(`Sync failed for project ${project.id}:`, e instanceof AppError ? `[${e.code}] ${e.internal || e.message}` : (e?.stack || e), e?.stderr || '');
      if (project.syncState === 'error' && project.syncMessage === message) return; // already reported
      await updateProject(project.id, user.id, { syncState: 'error', syncMessage: message, lastCheckedAt: nowIso() })
        .catch(err => console.error(`Sync ${project.id}: could not record failure: ${err.message}`));
      broadcast(user.id, { type: 'sync-error', projectId: project.id });
    }
  });
}
const BACKGROUND_JOB_KEY = 'background:sync';
let syncRunning = false;
async function syncAll() {
  if (syncRunning || !supabase) return;
  syncRunning = true;
  try {
    // Fetch all connected projects at once instead of querying projects separately
    // for every user on every polling interval.
    const [users, projects] = await Promise.all([dbListUsers(), dbListConnectedProjects()]);
    const owners = new Map(users.filter(user => user.githubTokenEnc).map(user => [String(user.id), user]));
    const branchLists = new Map();
    for (const project of projects) {
      const user = owners.get(String(project.userId));
      if (!user) continue;
      // Routine polling competes fairly for the same slots as user-triggered work.
      const slot = JOB_GATE.tryAcquire(BACKGROUND_JOB_KEY);
      if (!slot.ok) continue;
      try {
        await syncProjectForUser(user, project, { background: true, branchLists });
      } catch (e) {
        console.error(`Auto-sync failed for project ${project.id}:`, e.message);
      } finally {
        slot.release();
      }
    }
  } catch (e) {
    console.error('Auto-sync cycle failed:', e.message);
  } finally {
    syncRunning = false;
  }
}

let gitCheck = null;
function gitCredentialsWork() {
  gitCheck ??= (async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gpp-gitcheck-'));
    const token = crypto.randomBytes(8).toString('hex');
    try { await checkGitCredentials(runGit, dir, gitAuthEnv(token), token); return true; }
    catch (e) { console.error(`git credential self-check failed: ${e.internal || e.message}`); gitCheck = null; return false; }
    finally { await fs.rm(dir, { recursive: true, force: true }); }
  })();
  return gitCheck;
}
app.get('/api/health', async (_req, res) => {
  let persistence = hasSupabase ? 'supabase-postgres-and-storage' : 'local-ephemeral';
  let datastore = 'not-configured';
  if (supabase) {
    const { error } = await supabase.from('users').select('id').limit(1);
    datastore = error ? 'error' : 'ready';
    if (error && isProd) return res.status(503).json({ ok: false, app: APP_NAME, persistence, datastore, error: 'Persistent datastore is unavailable.', code: 'DATASTORE_UNAVAILABLE' });
  }
  // Proves git can be handed a GitHub token on this host (no network); a failure here means every
  // push would fail, so the health check fails too.
  const git = await gitCredentialsWork() ? 'ready' : 'error';
  if (git === 'error') return res.status(503).json({ ok: false, app: APP_NAME, persistence, datastore, git, error: 'git cannot authenticate to GitHub on this server.', code: 'GIT_AUTH_SETUP' });
  res.json({ ok: true, app: APP_NAME, persistence, datastore, git, storageBucket: hasSupabase ? STORAGE_BUCKET : null, syncIntervalMs: SYNC_MS, maxArchiveMb: Math.round(MAX_ARCHIVE_SIZE / 1024 / 1024), maxSnapshots: MAX_SNAPSHOTS });
});

app.use((err, _req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(413).json({ error: `Upload rejected: ${err.message}`, code: 'UPLOAD_REJECTED' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body is not valid JSON.', code: 'INVALID_JSON' });
  if (err) return sendError(res, err, 'Unhandled request error');
  next();
});

async function cleanupUploads() {
  const now = Date.now();
  for (const name of await fs.readdir(UPLOAD_TEMP).catch(() => [])) {
    const p = path.join(UPLOAD_TEMP, name);
    const stat = await fs.stat(p).catch(() => null);
    if (stat && now - stat.mtimeMs > 60 * 60 * 1000) await fs.rm(p, { force: true }).catch(() => {});
  }
}
await cleanupUploads();
if (supabase) {
  setInterval(() => { cleanupAuthRecords(); }, 15 * 60 * 1000).unref();
  setInterval(() => { syncAll(); }, SYNC_MS).unref();
}

// Unknown API paths are JSON 404s, not the HTML app shell below.
app.all('/api/{*splat}', (_req, res) => res.status(404).json({ error: 'Not found.', code: 'NOT_FOUND' }));

// Backend-hosted UI remains available. GitHub Pages publishes public/ separately.
app.get('/{*splat}', (_req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));
app.listen(PORT, HOST, () => console.log(`${APP_NAME} running on http://${HOST}:${PORT}`));
