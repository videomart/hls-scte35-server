'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Usuários do painel admin, sessões e trilha de auditoria.
//
// Três níveis:
//   super    -- criado pela Videomart a partir de ADMIN_USER/ADMIN_PASS (.env).
//               Oculto: nunca aparece nem pode ser alterado pelo painel do canal.
//   admin    -- responsável do canal; gerencia usuários e entradas.
//   operador -- usa o painel para organizar a operação; não gerencia usuários.
//
// Senhas com scrypt (nativo do Node). Sessão = cookie assinado (HMAC), sem
// estado no servidor: sobrevive a reinício e é invalidada quando a senha do
// usuário muda ou ele é removido (tokenVersion).
const DATA_DIR = process.env.AUTH_DIR || path.join(__dirname, 'logs');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');
const SECRET_FILE = path.join(DATA_DIR, '.session-secret');

const COOKIE_NAME = 'scte_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_AUDIT_BYTES = 2 * 1024 * 1024;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const MIN_PASSWORD = 8;
const ROLES = ['admin', 'operador']; // papéis criáveis pelo painel

let users = new Map(); // username -> { username, name, role, hash, tokenVersion, createdAt }
let secret = null;

// --- Senhas ---

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [alg, saltHex, hashHex] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const got = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// --- Persistência ---

function persistUsers() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(Array.from(users.values()), null, 2), { mode: 0o600 });
  fs.renameSync(tmp, USERS_FILE);
}

function loadSecret() {
  try {
    secret = Buffer.from(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex');
    if (secret.length >= 32) return;
  } catch (e) { /* gera abaixo */ }
  secret = crypto.randomBytes(48);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SECRET_FILE, secret.toString('hex'), { mode: 0o600 });
}

// O super é sempre espelho do .env: trocar ADMIN_PASS e reiniciar troca a senha.
function syncSuperFromEnv() {
  const envUser = (process.env.ADMIN_USER || '').trim().toLowerCase();
  const envPass = process.env.ADMIN_PASS || '';
  if (!envUser || !envPass) {
    if (![...users.values()].some((u) => u.role === 'super')) {
      console.warn('[auth] ADMIN_USER/ADMIN_PASS não definidos e não há super cadastrado.');
    }
    return;
  }
  const clash = users.get(envUser);
  if (clash && clash.role !== 'super') {
    console.warn(`[auth] ADMIN_USER "${envUser}" coincide com um usuário comum; super não criado.`);
    return;
  }
  let changed = false;
  for (const [name, u] of users) {
    if (u.role === 'super' && name !== envUser) {
      users.delete(name);
      changed = true;
    }
  }
  const current = users.get(envUser);
  if (!current) {
    users.set(envUser, {
      username: envUser, name: 'Suporte', role: 'super',
      hash: hashPassword(envPass), tokenVersion: 1, createdAt: new Date().toISOString(),
    });
    changed = true;
  } else if (!verifyPassword(envPass, current.hash)) {
    current.hash = hashPassword(envPass);
    current.tokenVersion += 1;
    changed = true;
  }
  if (changed) persistUsers();
}

function init() {
  try {
    const raw = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    users = new Map(raw.map((u) => [u.username, u]));
  } catch (e) {
    users = new Map();
  }
  loadSecret();
  syncSuperFromEnv();
}

// --- Sessões (cookie assinado) ---

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function readToken(token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function isSecure(req) {
  return req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
}

function getSession(req) {
  const payload = readToken(parseCookies(req)[COOKIE_NAME]);
  if (!payload || !payload.exp || payload.exp < Date.now()) return null;
  const user = users.get(payload.u);
  if (!user || user.tokenVersion !== payload.v) return null;
  return { username: user.username, name: user.name, role: user.role };
}

function sessionCookie(req, user) {
  const token = sign({ u: user.username, v: user.tokenVersion, exp: Date.now() + SESSION_TTL_MS });
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=${SESSION_TTL_MS / 1000}${isSecure(req) ? '; Secure' : ''}`;
}

function clearCookie(req) {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=0${isSecure(req) ? '; Secure' : ''}`;
}

// Requisições que alteram estado só valem se vierem da própria página.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch (e) {
    return false;
  }
}

// --- Login com limite de tentativas (por IP + usuário) ---

const attempts = new Map(); // chave -> { fails, lockedUntil }
const MAX_FAILS = 6;
const LOCK_MS = 5 * 60 * 1000;

function login(username, password, ip) {
  const name = String(username || '').trim().toLowerCase();
  const key = `${ip}|${name}`;
  const state = attempts.get(key) || { fails: 0, lockedUntil: 0 };
  if (state.lockedUntil > Date.now()) {
    const min = Math.ceil((state.lockedUntil - Date.now()) / 60000);
    return { error: `Muitas tentativas. Tente novamente em ${min} min.`, status: 429 };
  }
  const user = users.get(name);
  // Executa o scrypt mesmo sem usuário, para não revelar quais existem pelo tempo.
  const ok = user ? verifyPassword(String(password || ''), user.hash)
                  : (verifyPassword('x', 'scrypt$00$00'), false);
  if (!ok) {
    state.fails += 1;
    if (state.fails >= MAX_FAILS) {
      state.fails = 0;
      state.lockedUntil = Date.now() + LOCK_MS;
    }
    attempts.set(key, state);
    return { error: 'Usuário ou senha inválidos.', status: 401 };
  }
  attempts.delete(key);
  return { user };
}

// --- Gestão de usuários (somente admin/super; super é invisível e imutável) ---

function publicUser(u) {
  return { username: u.username, name: u.name, role: u.role, createdAt: u.createdAt };
}

function canManage(actor) {
  return actor && (actor.role === 'admin' || actor.role === 'super');
}

function listUsers(actor) {
  if (!canManage(actor)) throw httpError(403, 'Sem permissão.');
  return [...users.values()]
    .filter((u) => u.role !== 'super')
    .map(publicUser)
    .sort((a, b) => a.username.localeCompare(b.username));
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw httpError(400, `A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres.`);
  }
  if (password.length > 128) throw httpError(400, 'A senha é muito longa (máximo 128 caracteres).');
}

function validateName(name) {
  const n = String(name || '').trim();
  if (!n) throw httpError(400, 'Informe o nome do usuário.');
  if (n.length > 60) throw httpError(400, 'O nome é muito longo (máximo 60 caracteres).');
  return n;
}

function createUser(actor, { username, name, password, role }) {
  if (!canManage(actor)) throw httpError(403, 'Sem permissão.');
  const uname = String(username || '').trim().toLowerCase();
  if (!USERNAME_RE.test(uname)) {
    throw httpError(400, 'Usuário inválido: use 3-32 caracteres (letras minúsculas, números, ponto, hífen ou sublinhado).');
  }
  if (!ROLES.includes(role)) throw httpError(400, 'Perfil inválido.');
  if (users.has(uname)) throw httpError(409, `O usuário "${uname}" já existe.`);
  validatePassword(password);
  const record = {
    username: uname, name: validateName(name), role,
    hash: hashPassword(password), tokenVersion: 1, createdAt: new Date().toISOString(),
  };
  users.set(uname, record);
  persistUsers();
  return publicUser(record);
}

function findManageable(actor, username) {
  if (!canManage(actor)) throw httpError(403, 'Sem permissão.');
  const u = users.get(String(username || ''));
  if (!u || u.role === 'super') throw httpError(404, 'Usuário não encontrado.'); // super não existe para o painel
  return u;
}

function updateUser(actor, username, { name, password, role }) {
  const u = findManageable(actor, username);
  if (name !== undefined) u.name = validateName(name);
  if (role !== undefined) {
    if (!ROLES.includes(role)) throw httpError(400, 'Perfil inválido.');
    if (u.username === actor.username && role !== u.role) {
      throw httpError(400, 'Você não pode alterar o seu próprio perfil.');
    }
    u.role = role;
  }
  if (password !== undefined && password !== '') {
    validatePassword(password);
    u.hash = hashPassword(password);
    u.tokenVersion += 1; // derruba as sessões abertas desse usuário
  }
  persistUsers();
  return publicUser(u);
}

function deleteUser(actor, username) {
  const u = findManageable(actor, username);
  if (u.username === actor.username) throw httpError(400, 'Você não pode remover o seu próprio usuário.');
  users.delete(u.username);
  persistUsers();
}

function changeOwnPassword(actor, current, next) {
  const u = users.get(actor.username);
  if (!u || u.role === 'super') throw httpError(400, 'Este usuário não pode trocar a senha pelo painel.');
  if (!verifyPassword(String(current || ''), u.hash)) throw httpError(400, 'Senha atual incorreta.');
  validatePassword(next);
  u.hash = hashPassword(next);
  u.tokenVersion += 1;
  persistUsers();
  return u;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// --- Auditoria ---

// Ações do super ficam marcadas como ocultas: só ele as enxerga.
function audit(actor, action, target, ip, detail) {
  const entry = {
    ts: new Date().toISOString(),
    actor: actor ? actor.username : null,
    role: actor ? actor.role : null,
    action,
    target: target || null,
    ip: ip || null,
    detail: detail || undefined,
    hidden: actor && actor.role === 'super' ? true : undefined,
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      if (fs.statSync(AUDIT_FILE).size > MAX_AUDIT_BYTES) {
        const lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean);
        fs.writeFileSync(AUDIT_FILE, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n');
      }
    } catch (e) { /* arquivo ainda não existe */ }
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n');
  } catch (e) {
    console.error('[auth] falha ao gravar auditoria:', e.message);
  }
}

function readAudit(actor, limit = 100) {
  if (!canManage(actor)) throw httpError(403, 'Sem permissão.');
  let lines = [];
  try {
    lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n').filter(Boolean);
  } catch (e) { return []; }
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry.hidden && actor.role !== 'super') continue;
      out.push(entry);
    } catch (e) { /* linha truncada */ }
  }
  return out;
}

module.exports = {
  init, getSession, sessionCookie, clearCookie, sameOrigin, login,
  listUsers, createUser, updateUser, deleteUser, changeOwnPassword,
  audit, readAudit, canManage, ROLES,
};
