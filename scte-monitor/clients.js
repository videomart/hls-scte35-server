'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Armazenamento de clientes: arquivo JSON com escrita atômica (write em
// tmp + rename), suficiente para o volume esperado (dezenas de clientes,
// escritas raras via painel admin). Nome de usuário = nome do path SRT/HLS
// e também o segmento da URL pública (streaming.tvtupi.com.br/<usuario>).
const CLIENTS_FILE = process.env.CLIENTS_FILE || path.join(__dirname, 'logs', 'clients.json');

const USERNAME_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
// Cada cliente tem uma porta SRT dedicada (o TVPlay conecta aqui, não mais
// direto no MediaMTX): o MediaMTX descarta silenciosamente qualquer track de
// codec desconhecido (inclui SCTE-35) já na recepção -- "skipping track N
// (unsupported codec)" -- então o SCTE-35 precisa passar por um relay tsp
// bruto (bytes crus, sem demux) antes de chegar no MediaMTX.
const SRT_PORT_BASE = Number(process.env.SRT_PORT_BASE || 8900);
const SRT_PORT_MAX = Number(process.env.SRT_PORT_MAX || 8930);

// username -> { username, passphrase, srtPort, createdAt, displayName, description, group }
// `username` é o identificador técnico (path SRT/HLS, streamid e URL pública) e
// nunca muda depois de criado: alterá-lo derrubaria o encoder. Nome de exibição,
// descrição e etiqueta (uma por entrada) são livres e editáveis.
let clients = new Map();

function allocPort() {
  const used = new Set([...clients.values()].map((c) => c.srtPort).filter(Boolean));
  for (let p = SRT_PORT_BASE; p <= SRT_PORT_MAX; p++) {
    if (!used.has(p)) return p;
  }
  throw new Error(`Sem portas SRT disponíveis (limite: ${SRT_PORT_MAX - SRT_PORT_BASE + 1} clientes)`);
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(CLIENTS_FILE, 'utf8'));
    clients = new Map(raw.map((c) => [c.username, c]));
  } catch (e) {
    clients = new Map();
  }
}

function persist() {
  fs.mkdirSync(path.dirname(CLIENTS_FILE), { recursive: true });
  const tmp = CLIENTS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(Array.from(clients.values()), null, 2));
  fs.renameSync(tmp, CLIENTS_FILE);
}

function validateUsername(username) {
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    throw new Error('Usuário inválido: use 3-32 caracteres, letras minúsculas, números e hífen, começando e terminando com letra/número.');
  }
  // Reservado: caminhos internos usados pelo próprio servidor.
  const reserved = ['admin', 'events', 'history', 'hls-live', 'api', 'branding', 'player'];
  if (reserved.includes(username)) {
    throw new Error(`"${username}" é um nome reservado.`);
  }
}

function generatePassphrase() {
  // SRT exige passphrase entre 10 e 79 caracteres.
  return crypto.randomBytes(12).toString('base64url'); // 16 chars
}

// Inclui a passphrase -- só chamado atrás de login do painel admin (sessão em
// server.js), não é exposto em nenhuma rota pública.
function list() {
  return Array.from(clients.values()).map((c) => ({
    username: c.username,
    passphrase: c.passphrase,
    srtPort: c.srtPort,
    createdAt: c.createdAt,
    displayName: c.displayName || c.username, // registros antigos não têm nome
    description: c.description || '',
    group: c.group || '',
  }));
}

const MAX_NAME = 60;
const MAX_DESCRIPTION = 200;
const MAX_GROUP = 30;

function cleanText(value, max, label) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (text.length > max) {
    throw new Error(`${label} muito longo(a) (máximo ${max} caracteres).`);
  }
  return text;
}

// Etiqueta: se já existe outra com a mesma grafia ignorando maiúsculas, adota a
// existente ("igrejas" vira "Igrejas"), evitando etiquetas duplicadas.
function normalizeGroup(value, exceptUsername) {
  const group = cleanText(value, MAX_GROUP, 'Etiqueta');
  if (!group) return '';
  for (const c of clients.values()) {
    if (c.username !== exceptUsername && c.group && c.group.toLowerCase() === group.toLowerCase()) {
      return c.group;
    }
  }
  return group;
}

function cleanInfo(username, info, current) {
  const out = {};
  if (info.displayName !== undefined) {
    out.displayName = cleanText(info.displayName, MAX_NAME, 'Nome') || username;
  } else if (!current) {
    out.displayName = username;
  }
  if (info.description !== undefined) out.description = cleanText(info.description, MAX_DESCRIPTION, 'Descrição');
  else if (!current) out.description = '';
  if (info.group !== undefined) out.group = normalizeGroup(info.group, username);
  else if (!current) out.group = '';
  return out;
}

function get(username) {
  return clients.get(username) || null;
}

// SRT exige passphrase entre 10 e 79 caracteres. Validar aqui evita que o erro
// cru da API do MediaMTX chegue ao painel.
function validatePassphrase(passphrase) {
  if (passphrase.length < 10) {
    throw new Error(`A senha SRT é muito curta (${passphrase.length} caracteres). Use pelo menos 10 caracteres ou deixe em branco para gerar uma automaticamente.`);
  }
  if (passphrase.length > 79) {
    throw new Error(`A senha SRT é muito longa (${passphrase.length} caracteres). Use no máximo 79 caracteres.`);
  }
}

function create(username, passphrase, info = {}) {
  validateUsername(username);
  if (clients.has(username)) {
    throw new Error(`O identificador "${username}" já existe.`);
  }
  if (passphrase) validatePassphrase(passphrase);
  const meta = cleanInfo(username, info, null);
  const record = {
    username,
    passphrase: passphrase || generatePassphrase(),
    srtPort: allocPort(),
    createdAt: new Date().toISOString(),
    ...meta,
  };
  clients.set(username, record);
  persist();
  return record;
}

function remove(username) {
  const existed = clients.delete(username);
  if (existed) persist();
  return existed;
}

// Atualiza só nome, descrição e etiqueta -- não mexe em senha nem em porta.
function updateInfo(username, info) {
  const record = clients.get(username);
  if (!record) {
    throw new Error(`Entrada "${username}" não encontrada.`);
  }
  Object.assign(record, cleanInfo(username, info, record));
  persist();
  return record;
}

function updatePassphrase(username, passphrase) {
  const record = clients.get(username);
  if (!record) {
    throw new Error(`Usuário "${username}" não encontrado.`);
  }
  const newPassphrase = passphrase || generatePassphrase();
  validatePassphrase(newPassphrase);
  record.passphrase = newPassphrase;
  persist();
  return record;
}

load();

// Migração: clientes cadastrados antes da porta SRT dedicada existir
// recebem uma na próxima carga (também precisam ser reprovisionados no
// MediaMTX com srtReadPassphrase -- ver server.js/mediamtx-api.js).
let migratedOnLoad = false;
for (const c of clients.values()) {
  if (!c.srtPort) {
    try {
      c.srtPort = allocPort();
      migratedOnLoad = true;
    } catch (e) {
      console.warn(`[${c.username}] Falha ao migrar srtPort:`, e.message);
    }
  }
}
if (migratedOnLoad) persist();

module.exports = { list, get, create, remove, updateInfo, updatePassphrase, generatePassphrase, validateUsername };
