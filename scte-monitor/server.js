'use strict';

const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const clients = require('./clients');
const mediamtxApi = require('./mediamtx-api');
const auth = require('./auth');

const HTTP_PORT = process.env.HTTP_PORT || 8095;
// Host:porta do MediaMTX (rede interna Docker) para SRT local (relay de
// leitura, usado pelos processos tsp por-cliente) e para o proxy HLS.
const MEDIAMTX_HOST = process.env.MEDIAMTX_HOST || 'mediamtx';
const MEDIAMTX_SRT_PORT = process.env.MEDIAMTX_SRT_PORT || 8890;
const MEDIAMTX_HLS_PORT = process.env.MEDIAMTX_HLS_PORT || 8888;
const LOG_FILE = process.env.LOG_FILE || path.join(__dirname, 'logs', 'scte-events.log');
const HISTORY_DIR = process.env.HISTORY_DIR || path.join(__dirname, 'logs', 'history');
const MAX_HISTORY = 100;
// Evita que scte-events.log cresça sem limite: quando passar disso, mantém só
// a metade mais recente (checado a cada gravação, custo desprezível).
const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2MB

// Usuários do painel (super/admin/operador), sessões e auditoria: ver auth.js.
// ADMIN_USER/ADMIN_PASS definem o super (suporte Videomart), oculto no painel.
auth.init();

// Nome do canal desta instalação (opcional), exibido no login, no painel e nas
// páginas públicas. Uma instalação por canal de TV.
const CHANNEL_NAME = String(process.env.CHANNEL_NAME || '').trim().slice(0, 60);

// Aplicações externas da instalação, exibidas no menu lateral do painel
// (ex.: o playout). PLAYOUT_URL/PLAYOUT_NAME e APP_LINKS="Nome|https://url;Nome2|https://url2".
const APPS = (function () {
  const list = [];
  const add = (name, url) => {
    name = String(name || '').trim().slice(0, 40);
    url = String(url || '').trim();
    if (name && /^https?:\/\/\S+$/i.test(url)) list.push({ name, url });
  };
  if (process.env.PLAYOUT_URL) add(process.env.PLAYOUT_NAME || 'Playout', process.env.PLAYOUT_URL);
  String(process.env.APP_LINKS || '').split(';').forEach((item) => {
    const i = item.indexOf('|');
    if (i > 0) add(item.slice(0, i), item.slice(i + 1));
  });
  return list;
})();

fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
fs.mkdirSync(HISTORY_DIR, { recursive: true });

// --- Estado por cliente: histórico de cues, clientes SSE conectados, e o
// processo tsp de detecção ativo (um por cliente com stream ao vivo). ---
const perClientState = new Map(); // username -> { history, sseClients, tspProc, udpSocket, udpPort }

function getState(username) {
  let state = perClientState.get(username);
  if (!state) {
    state = {
      history: [],
      sseClients: new Set(),
      tspProc: null,
      udpSocket: null,
      udpPort: null,
      pendingTables: new Map(),
      // Breaks (cue-out/cue-in) usados pelo proxy HLS para anotar o manifest
      // com EXT-X-DATERANGE/CUE-OUT/CUE-IN -- ver updateActiveBreak/rewriteManifest.
      breaks: [],
      // Estatísticas do enlace SRT do encoder (reportadas pelo tsp). `live` é
      // null enquanto não há dados; `lastLiveAt` sobrevive a reinícios do tsp.
      live: null,
      liveSince: null,
      lastLiveAt: null,
    };
    perClientState.set(username, state);
    loadHistory(username, state);
  }
  return state;
}

// --- Status ao vivo: estatísticas SRT do enlace encoder -> tsp ---
// O tsp reporta uma linha JSON a cada STATS_INTERVAL_MS, mas só enquanto há
// dados trafegando. Sem relatório recente = entrada fora do ar.
const STATS_INTERVAL_MS = 2000;
const LIVE_TIMEOUT_MS = 3 * STATS_INTERVAL_MS;
const STATS_PREFIX = 'SRTSTATS:';

function handleSrtStats(username, json) {
  const state = getState(username);
  const now = Date.now();
  const wasLive = state.live && now - state.live.at < LIVE_TIMEOUT_MS;
  if (!wasLive) state.liveSince = now;
  const rx = (json.receive && json.receive.interval) || {};
  const total = (json.receive && json.receive.total) || {};
  state.live = {
    at: now,
    rttMs: json.global && json.global.instant ? json.global.instant['rtt-ms'] : null,
    bitrateMbps: rx['rate-mbps'] != null ? rx['rate-mbps'] : null,
    lostPackets: rx['lost-packets'] || 0,
    retransmittedPackets: rx['retransmitted-packets'] || 0,
    droppedPackets: rx['dropped-packets'] || 0,
    totalLostPackets: total['lost-packets'] || 0,
  };
  state.lastLiveAt = now;
}

// Uma linha de saída do tsp: estatísticas são consumidas (não vão para o log,
// senão cada entrada geraria uma linha de ~3KB a cada 2s); o resto é repassado.
function handleTspLine(username, line, stream) {
  const i = line.indexOf(STATS_PREFIX);
  if (i >= 0) {
    try {
      handleSrtStats(username, JSON.parse(line.slice(i + STATS_PREFIX.length)));
    } catch (e) { /* linha truncada: ignora */ }
    return;
  }
  if (line.trim()) stream.write(`[tsp:${username}] ${line}\n`);
}

function lineSplitter(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      onLine(buf.slice(0, nl).replace(/\r$/, ''));
      buf = buf.slice(nl + 1);
    }
    if (buf.length > 100000) buf = ''; // proteção contra linha sem fim
  };
}

function liveStatus(username) {
  const state = getState(username);
  const live = state.live;
  const online = !!live && Date.now() - live.at < LIVE_TIMEOUT_MS;
  return {
    online,
    since: online ? new Date(state.liveSince).toISOString() : null,
    lastSeenAt: state.lastLiveAt ? new Date(state.lastLiveAt).toISOString() : null,
    rttMs: online ? live.rttMs : null,
    bitrateMbps: online ? live.bitrateMbps : null,
    lostPackets: online ? live.lostPackets : 0,
    retransmittedPackets: online ? live.retransmittedPackets : 0,
    droppedPackets: online ? live.droppedPackets : 0,
    totalLostPackets: online ? live.totalLostPackets : 0,
  };
}

function historyFile(username) {
  return path.join(HISTORY_DIR, `${username}.json`);
}

function loadHistory(username, state) {
  try {
    state.history = JSON.parse(fs.readFileSync(historyFile(username), 'utf8'));
  } catch (e) {
    state.history = [];
  }
}

function persistHistory(username, state) {
  fs.writeFile(historyFile(username), JSON.stringify(state.history), (err) => {
    if (err) console.error(`[${username}] Falha ao gravar histórico:`, err.message);
  });
}

let logSizeCheckCounter = 0;

function rotateLogIfNeeded() {
  fs.stat(LOG_FILE, (err, stats) => {
    if (err || stats.size < MAX_LOG_BYTES) return;
    fs.readFile(LOG_FILE, 'utf8', (readErr, content) => {
      if (readErr) return;
      const lines = content.split('\n').filter(Boolean);
      const kept = lines.slice(-Math.floor(lines.length / 2));
      fs.writeFile(LOG_FILE, kept.join('\n') + '\n', (writeErr) => {
        if (writeErr) console.error('Falha ao rotacionar log:', writeErr.message);
      });
    });
  });
}

function appendLog(line) {
  fs.appendFile(LOG_FILE, line + '\n', (err) => {
    if (err) console.error('Falha ao gravar log:', err.message);
  });
  logSizeCheckCounter++;
  if (logSizeCheckCounter % 20 === 0) rotateLogIfNeeded();
}

function broadcast(state, event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of state.sseClients) {
    res.write(payload);
  }
}

function handleSpliceEvent(username, evt) {
  const state = getState(username);
  const eventId = evt['event-id'];
  // A tabela SCTE-35 bruta (com o splice_info_section em base64) chega via um
  // datagrama JSON separado -- na prática, DEPOIS do evento, não antes
  // (confirmado observando o tráfego real do splicemonitor em produção).
  // Guardamos as pendentes por eventId só como fallback para o caso raro de
  // chegar antes; o caminho normal é handleSpliceTable encontrar e
  // retroativamente enriquecer o registro já criado aqui (ver abaixo).
  const pending = state.pendingTables && state.pendingTables.get(eventId);
  if (state.pendingTables) state.pendingTables.delete(eventId);
  const record = {
    receivedAt: new Date().toISOString(),
    eventId,
    type: evt['event-type'], // "in" ou "out"
    progress: evt['progress'],
    splicePid: evt['splice-pid'],
    spliceInfoHex: pending ? pending.hex : null,
    durationMs: pending ? pending.durationMs : null,
  };
  state.history.unshift(record);
  if (state.history.length > MAX_HISTORY) state.history.length = MAX_HISTORY;
  persistHistory(username, state);

  const logLine = `[${record.receivedAt}] [${username}] CUE-${record.type.toUpperCase()} event-id=${record.eventId} pid=${record.splicePid} progress=${record.progress}`;
  console.log(logLine);
  appendLog(logLine);
  broadcast(state, record);
  updateActiveBreak(username, record);
}

// Extrai splice_event_id, o base64 do splice_info_section bruto, e a duração
// (segmentation_duration/break_duration, unidade 90kHz) de um datagrama de
// tabela SCTE-35 completa (emitido pelo splicemonitor com -a
// --meta-base64-sections, ao lado dos datagramas de "event"). Chega depois
// do evento correspondente -- procura o registro já criado por
// handleSpliceEvent (mesmo eventId, mesmo type quando dá pra inferir, ainda
// sem hex) e completa ali; se não achar (ordem invertida, caso raro), guarda
// como pendente para o próximo handleSpliceEvent consumir.
function handleSpliceTable(username, tableObj) {
  const state = getState(username);
  if (!state.pendingTables) state.pendingTables = new Map();

  const nodes = tableObj['#nodes'] || [];
  let base64Section = null;
  let eventId = null;
  let durationPts = null;
  let isOut = null; // out_of_network -- distingue o cue-out do cue-in de mesmo eventId
  for (const node of nodes) {
    if (node['#name'] === 'metadata') {
      const section = (node['#nodes'] || []).find((n) => n['#name'] === 'section');
      if (section && section.base64) base64Section = section.base64;
    } else if (node['#name'] === 'splice_insert') {
      eventId = node.splice_event_id;
      isOut = node.out_of_network === true || node.out_of_network === 'true';
      const bd = (node['#nodes'] || []).find((n) => n['#name'] === 'break_duration');
      if (bd && typeof bd.duration === 'number') durationPts = bd.duration;
    } else if (node['#name'] === 'time_signal') {
      const segDesc = (tableObj['#nodes'] || []).find((n) => n['#name'] === 'splice_segmentation_descriptor');
      if (segDesc) {
        eventId = segDesc.segmentation_event_id;
        isOut = segDesc.segmentation_type_id === 0x22 || segDesc.web_delivery_allowed === false;
        if (typeof segDesc.segmentation_duration === 'number') durationPts = segDesc.segmentation_duration;
      }
    }
  }
  if (eventId === null || !base64Section) return;

  const hex = Buffer.from(base64Section, 'base64').toString('hex');
  // duration_pts está em unidades de 90kHz, igual PTS.
  const durationMs = durationPts !== null ? Math.round(durationPts / 90) : null;
  const expectedType = isOut === null ? null : isOut ? 'out' : 'in';

  const target = state.history.find(
    (r) => r.eventId === eventId && r.spliceInfoHex === null && (expectedType === null || r.type === expectedType)
  );
  if (target) {
    target.spliceInfoHex = hex;
    target.durationMs = durationMs;
    persistHistory(username, state);
    updateActiveBreak(username, target); // agora com hex/duração -- reflete no manifest HLS
    return;
  }

  // Evento ainda não chegou (ordem invertida) -- guarda para handleSpliceEvent consumir.
  state.pendingTables.set(eventId, { hex, durationMs });
  if (state.pendingTables.size > 20) {
    const oldestKey = state.pendingTables.keys().next().value;
    state.pendingTables.delete(oldestKey);
  }
}

// Duração default de um break quando o cue-out não veio com duration_pts
// (ex: splice_immediate sem break_duration) -- usada só como teto de
// segurança para não deixar EXT-X-DATERANGE aberto indefinidamente caso o
// cue-in correspondente nunca chegue.
const DEFAULT_BREAK_MS = 4 * 60 * 1000;
const MAX_BREAKS_TRACKED = 20;

// Mantém a lista de breaks (cue-out .. cue-in) usada pelo proxy HLS para
// decidir em quais segmentos do manifest inserir EXT-X-DATERANGE/CUE-OUT/
// CUE-IN. Um cue-out abre/atualiza um break (fim estimado por duração, se
// conhecida); o cue-in seguinte com o mesmo eventId fecha esse break com o
// horário real. Chamada duas vezes por lado (uma vez no cue em si, sem hex
// ainda, e de novo quando handleSpliceTable completa o hex/duração) -- por
// isso atualiza em vez de sempre criar.
function updateActiveBreak(username, record) {
  const state = getState(username);
  const startAt = new Date(record.receivedAt).getTime();

  if (record.type === 'out') {
    let brk = state.breaks.find((b) => b.eventId === record.eventId && !b.closed);
    if (!brk) {
      brk = { eventId: record.eventId, closed: false };
      state.breaks.push(brk);
      if (state.breaks.length > MAX_BREAKS_TRACKED) state.breaks.shift();
    }
    brk.startAt = startAt;
    brk.plannedDurationMs = record.durationMs || null;
    brk.endAt = record.durationMs ? startAt + record.durationMs : startAt + DEFAULT_BREAK_MS;
    brk.spliceInfoHexOut = record.spliceInfoHex;
  } else if (record.type === 'in') {
    // Não filtra por !closed: a primeira chamada (cue-in sem hex ainda) já
    // fecha o break: closed=true; a segunda (quando handleSpliceTable
    // completa o hex) precisa achar esse mesmo break já fechado para
    // preencher spliceInfoHexIn -- só ignora um break de um eventId antigo
    // reaberto por engano (nunca deveria haver dois breaks closed com o
    // mesmo eventId ao mesmo tempo dado o MAX_BREAKS_TRACKED pequeno).
    const brk = [...state.breaks].reverse().find((b) => b.eventId === record.eventId);
    if (brk) {
      brk.endAt = startAt;
      if (record.spliceInfoHex) brk.spliceInfoHexIn = record.spliceInfoHex;
      brk.closed = true;
    }
  }
}

// --- Processo tsp por cliente: escuta SRT numa porta dedicada e detecta
// splice events via splicemonitor.
//
// O MediaMTX descarta silenciosamente qualquer track de codec desconhecido
// já na recepção SRT ("skipping track N (unsupported codec)"), incluindo o
// PID de SCTE-35 -- então ler de volta do MediaMTX nunca veria os cues,
// mesmo com a passphrase de leitura certa. Por isso o TVPlay não conecta
// mais direto no MediaMTX (porta 8890): conecta numa porta SRT dedicada
// deste detector (client.srtPort), que faz splicemonitor (detecta cues) E
// relay bruto (bytes crus, sem demux) para o MediaMTX -- preservando o PID
// SCTE-35 no caminho, mesmo que o MediaMTX descarte na hora de reexibir.
//
// Processo permanente por cliente (não mais sob demanda via hook): inicia
// no boot para todo cliente cadastrado, e auto-reinicia se cair (o listener
// precisa estar sempre de pé esperando o TVPlay conectar/reconectar). ---
let nextUdpPort = 9900;

function startCueDetector(username) {
  const state = getState(username);
  if (state.tspProc) return; // já rodando

  const client = clients.get(username);
  if (!client || !client.srtPort) {
    console.warn(`[${username}] startCueDetector: cliente sem srtPort, abortando`);
    return;
  }

  const udpPort = nextUdpPort++;
  state.udpPort = udpPort;

  const udpSocket = dgram.createSocket('udp4');
  udpSocket.on('message', (msg) => {
    if (process.env.SCTE_DEBUG_UDP) {
      console.log(`[${username}] UDP raw (${msg.length}b): ${msg.toString('utf8')}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(msg.toString('utf8'));
    } catch (e) {
      if (process.env.SCTE_DEBUG_UDP) console.log(`[${username}] JSON.parse falhou: ${e.message}`);
      return; // datagrama incompleto/fragmentado, ignora
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (!item) continue;
      if (item['#name'] === 'event') handleSpliceEvent(username, item);
      else if (item['#name'] === 'splice_information_table') handleSpliceTable(username, item);
    }
  });
  udpSocket.on('error', (err) => console.error(`[${username}] Erro no socket UDP:`, err.message));
  udpSocket.bind(udpPort, '127.0.0.1');
  state.udpSocket = udpSocket;

  const passphraseArgs = client.passphrase ? ['--passphrase', client.passphrase] : [];
  const args = [
    // Input: listener SRT na porta dedicada do cliente -- o TVPlay conecta aqui.
    '-I', 'srt', '--listener', `0.0.0.0:${client.srtPort}`, ...passphraseArgs,
    // Estatísticas reais do enlace do encoder (RTT, bitrate, perdas) para o status ao vivo.
    '--statistics-interval', String(STATS_INTERVAL_MS), `--json-line=${STATS_PREFIX}`,
    // Detecta os cues e emite o JSON via UDP local. -a + --meta-base64-sections
    // fazem o plugin também emitir a tabela SCTE-35 bruta (splice_info_section
    // completo em base64), usada para popular EXT-X-DATERANGE SCTE35-OUT/IN
    // no manifest HLS (ver handleSpliceTable).
    '-P', 'splicemonitor', '-a', '--meta-base64-sections', '--json-udp', `127.0.0.1:${udpPort}`,
    // Relay bruto (bytes crus, sem remux) para o MediaMTX -- preserva o PID
    // SCTE-35 no caminho até lá, mesmo que o MediaMTX o descarte ao exibir.
    '-O', 'srt', '--caller', `${MEDIAMTX_HOST}:${MEDIAMTX_SRT_PORT}`, '--streamid', `publish:${username}`, ...passphraseArgs,
  ];
  console.log(`[${username}] Iniciando detector+relay (SRT :${client.srtPort} -> mediamtx:${MEDIAMTX_SRT_PORT}):`, args.join(' '));
  const proc = spawn('tsp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  state.tspProc = proc;

  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', lineSplitter((line) => handleTspLine(username, line, process.stdout)));
  proc.stderr.on('data', lineSplitter((line) => handleTspLine(username, line, process.stderr)));
  proc.on('exit', (code, signal) => {
    console.log(`[${username}] Detector+relay encerrou (code=${code}, signal=${signal})`);
    state.tspProc = null;
    state.live = null; // detector parou: sem enlace
    if (state.udpSocket) {
      state.udpSocket.close();
      state.udpSocket = null;
    }
    // O listener precisa estar sempre de pé para aceitar a próxima conexão
    // do TVPlay. Delay evita loop apertado se o MediaMTX estiver indisponível.
    setTimeout(() => {
      if (clients.get(username) && !getState(username).tspProc) startCueDetector(username);
    }, 3000);
  });
}

// kill('SIGTERM') não mata o processo instantaneamente -- se o chamador for
// reiniciar o detector logo em seguida (ex: troca de senha), precisa esperar
// a morte de fato ou startCueDetector encontra state.tspProc ainda
// preenchido (apontando pro processo antigo) e não faz nada.
function stopCueDetector(username) {
  return new Promise((resolve) => {
    const state = perClientState.get(username);
    if (!state || !state.tspProc) {
      resolve();
      return;
    }
    const proc = state.tspProc;
    proc.removeAllListeners('exit'); // não reiniciar sozinho: paramos por um motivo explícito
    proc.once('exit', () => {
      state.tspProc = null;
      if (state.udpSocket) {
        state.udpSocket.close();
        state.udpSocket = null;
      }
      resolve();
    });
    proc.kill('SIGTERM');
  });
}

// --- HTTP: pagina + SSE + historico + admin ---
const PUBLIC_DIR = path.join(__dirname, 'public');
const ADMIN_DIR = path.join(__dirname, 'admin');

const HLS_PROXY_PREFIX = '/hls-live/';

// Formata um Date no formato de EXT-X-DATERANGE (ISO8601 com milissegundos).
function isoNoMs(date) {
  return date.toISOString();
}

// Reescreve um manifest .m3u8 (mpegts, com EXT-X-PROGRAM-DATE-TIME por
// segmento) inserindo EXT-X-DATERANGE (SCTE35-OUT/IN em hex, formato mais
// aceito por SSAI de mercado como MediaTailor/MediaPackage) e, para
// compatibilidade com players/SSAI legados, EXT-X-CUE-OUT/CUE-OUT-CONT/
// CUE-IN -- ancorados no segmento cujo PDT é o mais próximo (>=) do início
// de cada break conhecido.
//
// Limitação conhecida e aceita: o corte de segmento em si não muda -- a tag
// fica anotada no segmento de ~2s mais próximo do timestamp real do cue, não
// exatamente no frame do splice. Ver rtmp_servidor_api_contract (memória)
// para o racional dessa escolha.
function rewriteManifest(text, breaks) {
  if (!breaks || breaks.length === 0) return text;

  const lines = text.split('\n');
  const segments = []; // { pdtLineIndex, uriLineIndex, pdt }
  let pendingPdt = null;
  let pendingPdtIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      pendingPdt = new Date(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length).trim());
      pendingPdtIndex = i;
    } else if (line.startsWith('#EXTINF:') && pendingPdt) {
      segments.push({ insertBeforeIndex: pendingPdtIndex, pdt: pendingPdt });
      pendingPdt = null;
    }
  }
  if (segments.length === 0) return text; // sem PDT, não há como ancorar as tags

  const insertions = new Map(); // insertBeforeIndex -> [linhas a inserir antes]

  for (const brk of breaks) {
    // Só considera breaks cuja janela toca o intervalo coberto pela playlist
    // atual (segmento mais antigo até o mais novo) -- evita reanotar breaks
    // já totalmente fora da janela deslizante.
    const playlistStart = segments[0].pdt.getTime();
    const playlistEnd = segments[segments.length - 1].pdt.getTime();
    if (brk.endAt < playlistStart || brk.startAt > playlistEnd + 10000) continue;

    // Segmento de início: o primeiro cujo PDT já alcançou o startAt do break.
    const startSeg = segments.find((s) => s.pdt.getTime() >= brk.startAt) || segments[segments.length - 1];
    const startDate = isoNoMs(new Date(brk.startAt));
    const scte35Out = brk.spliceInfoHexOut ? `0x${brk.spliceInfoHexOut}` : null;
    const scte35In = brk.spliceInfoHexIn ? `0x${brk.spliceInfoHexIn}` : null;
    // Duração real só é conhecida quando veio no cue-out (plannedDurationMs)
    // ou quando o break já foi fechado por um cue-in. Sem isso, não inventa
    // número -- SSAI de mercado usa PLANNED-DURATION para pré-buscar
    // anúncios, e um valor errado (o teto interno DEFAULT_BREAK_MS) é pior
    // que omitir o atributo.
    const knownDurationMs = brk.closed ? brk.endAt - brk.startAt : brk.plannedDurationMs;
    const durationSec = knownDurationMs !== null ? Math.round(knownDurationMs / 1000) : null;

    const daterangeAttrs = [`ID="${brk.eventId}"`, `START-DATE="${startDate}"`];
    if (durationSec !== null) {
      daterangeAttrs.push(brk.closed ? `DURATION=${durationSec}` : `PLANNED-DURATION=${durationSec}`);
    }
    daterangeAttrs.push(`CLASS="com.tvtupi.scte35"`);
    if (scte35Out) daterangeAttrs.push(`SCTE35-OUT=${scte35Out}`);
    if (scte35In) daterangeAttrs.push(`SCTE35-IN=${scte35In}`);

    const linesToInsert = [`#EXT-X-DATERANGE:${daterangeAttrs.join(',')}`];
    linesToInsert.push(durationSec !== null ? `#EXT-X-CUE-OUT:${durationSec}` : '#EXT-X-CUE-OUT');

    const existing = insertions.get(startSeg.insertBeforeIndex) || [];
    insertions.set(startSeg.insertBeforeIndex, existing.concat(linesToInsert));

    // Segmentos intermediários dentro do break recebem CUE-OUT-CONT (prática
    // padrão para players/SSAI legados que dependem de anotação contínua,
    // não só do marcador inicial). Sem duração conhecida, não há como que
    // calcular o fim do break ainda -- não emite CONT/CUE-IN até o cue-in
    // real ou uma duração chegar (a próxima carga do manifest resolve isso).
    if (knownDurationMs === null) continue;

    const endSeg = segments.find((s) => s.pdt.getTime() >= brk.endAt);
    const startIdx = segments.indexOf(startSeg);
    const endIdx = endSeg ? segments.indexOf(endSeg) : segments.length;
    for (let idx = startIdx + 1; idx < endIdx; idx++) {
      const seg = segments[idx];
      const elapsedSec = Math.round((seg.pdt.getTime() - brk.startAt) / 1000);
      const contExisting = insertions.get(seg.insertBeforeIndex) || [];
      insertions.set(
        seg.insertBeforeIndex,
        contExisting.concat([`#EXT-X-CUE-OUT-CONT:${elapsedSec}/${durationSec}`])
      );
    }

    // CUE-IN no primeiro segmento cujo PDT alcança o fim do break (só quando
    // o break já foi fechado por um cue-in real -- senão ainda está em curso).
    if (brk.closed && endSeg && endSeg !== startSeg) {
      const endExisting = insertions.get(endSeg.insertBeforeIndex) || [];
      insertions.set(endSeg.insertBeforeIndex, endExisting.concat(['#EXT-X-CUE-IN']));
    }
  }

  if (insertions.size === 0) return text;

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const toInsert = insertions.get(i);
    if (toInsert) out.push(...toInsert);
    out.push(lines[i]);
  }
  return out.join('\n');
}

function proxyHls(req, res) {
  const targetPath = req.url.slice(HLS_PROXY_PREFIX.length - 1); // mantém a barra inicial
  // targetPath inclui query string (ex: "...index.m3u8?session=..." -- o
  // MediaMTX usa isso para cookieCheck/sessão) -- não dá pra usar endsWith
  // direto, senão nunca bate e o manifest passa como pipe binário sem as
  // tags SCTE-35.
  const isManifest = targetPath.split('?')[0].endsWith('.m3u8');
  const proxyReq = http.request(
    {
      host: MEDIAMTX_HOST,
      port: MEDIAMTX_HLS_PORT,
      path: targetPath,
      method: req.method,
      headers: req.headers,
    },
    (proxyRes) => {
      const headers = { ...proxyRes.headers };
      // O MediaMTX responde redirects (ex: cookieCheck) com Location absoluto
      // sem o prefixo do proxy -- sem isso o browser tenta acessar a origem
      // errada (fora de /hls-live/) e recebe 404.
      if (headers.location && headers.location.startsWith('/')) {
        headers.location = HLS_PROXY_PREFIX.slice(0, -1) + headers.location;
      }

      if (!isManifest || proxyRes.statusCode !== 200) {
        res.writeHead(proxyRes.statusCode, headers);
        proxyRes.pipe(res);
        return;
      }

      // Manifest: buferiza (pequeno, texto) para poder reescrever com as
      // tags SCTE-35 antes de responder.
      const chunks = [];
      proxyRes.on('data', (c) => chunks.push(c));
      proxyRes.on('end', () => {
        const original = Buffer.concat(chunks).toString('utf8');
        const username = targetPath.split('/').filter(Boolean)[0] || '';
        const state = perClientState.get(username);
        const rewritten = state ? rewriteManifest(original, state.breaks) : original;
        const body = Buffer.from(rewritten, 'utf8');
        headers['content-length'] = body.length;
        res.writeHead(proxyRes.statusCode, headers);
        res.end(body);
      });
    }
  );
  proxyReq.on('error', (err) => {
    res.writeHead(502);
    res.end('Erro ao contactar o servidor de vídeo: ' + err.message);
  });
  req.pipe(proxyReq);
}

function serveFile(baseDir, urlPath, req, res) {
  const filePath = path.join(baseDir, path.normalize(urlPath).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || '';
}

// --- Endpoints do painel admin, protegidos por sessão (login em /admin/login). ---
async function handleAdminApi(req, res, urlPath) {
  const ip = clientIp(req);

  if (urlPath === '/admin/api/login' && req.method === 'POST') {
    if (!auth.sameOrigin(req)) { sendJson(res, 403, { error: 'Origem não permitida.' }); return true; }
    try {
      const body = await readJsonBody(req);
      const result = auth.login(body.username, body.password, ip);
      if (result.error) { sendJson(res, result.status, { error: result.error }); return true; }
      auth.audit(result.user, 'login', null, ip);
      res.setHeader('Set-Cookie', auth.sessionCookie(req, result.user));
      sendJson(res, 200, { username: result.user.username, name: result.user.name, role: result.user.role });
    } catch (err) {
      sendJson(res, 400, { error: 'Requisição inválida.' });
    }
    return true;
  }

  const session = auth.getSession(req);
  if (!session) {
    sendJson(res, 401, { error: 'Sessão expirada. Faça login novamente.' });
    return true;
  }
  if (req.method !== 'GET' && !auth.sameOrigin(req)) {
    sendJson(res, 403, { error: 'Origem não permitida.' });
    return true;
  }

  if (urlPath === '/admin/api/logout' && req.method === 'POST') {
    auth.audit(session, 'logout', null, ip);
    res.setHeader('Set-Cookie', auth.clearCookie(req));
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (urlPath === '/admin/api/status' && req.method === 'GET') {
    const out = {};
    for (const c of clients.list()) out[c.username] = liveStatus(c.username);
    sendJson(res, 200, out);
    return true;
  }

  if (urlPath === '/admin/api/me' && req.method === 'GET') {
    sendJson(res, 200, { ...session, canManageUsers: auth.canManage(session), apps: APPS });
    return true;
  }

  if (urlPath === '/admin/api/me/password' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const user = auth.changeOwnPassword(session, body.current, body.next);
      auth.audit(session, 'senha.propria', session.username, ip);
      res.setHeader('Set-Cookie', auth.sessionCookie(req, user)); // mantém esta sessão válida
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message });
    }
    return true;
  }

  if (urlPath === '/admin/api/users' || urlPath.startsWith('/admin/api/users/')) {
    const target = urlPath === '/admin/api/users' ? null : decodeURIComponent(urlPath.slice('/admin/api/users/'.length));
    try {
      if (!target && req.method === 'GET') {
        sendJson(res, 200, auth.listUsers(session));
      } else if (!target && req.method === 'POST') {
        const created = auth.createUser(session, await readJsonBody(req));
        auth.audit(session, 'usuario.criar', created.username, ip, created.role);
        sendJson(res, 201, created);
      } else if (target && req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = auth.updateUser(session, target, body);
        auth.audit(session, 'usuario.editar', target, ip, body.password ? 'senha alterada' : undefined);
        sendJson(res, 200, updated);
      } else if (target && req.method === 'DELETE') {
        auth.deleteUser(session, target);
        auth.audit(session, 'usuario.remover', target, ip);
        sendJson(res, 200, { ok: true });
      } else {
        sendJson(res, 405, { error: 'Método não permitido.' });
      }
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message });
    }
    return true;
  }

  if (urlPath === '/admin/api/audit' && req.method === 'GET') {
    try {
      sendJson(res, 200, auth.readAudit(session, 100));
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message });
    }
    return true;
  }

  if (urlPath === '/admin/api/clients' && req.method === 'GET') {
    sendJson(res, 200, clients.list());
    return true;
  }

  if (urlPath === '/admin/api/clients' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const record = clients.create(body.username, body.passphrase, {
        displayName: body.displayName, description: body.description, group: body.group,
      });
      try {
        await mediamtxApi.addOrReplacePath(record.username, record.passphrase);
      } catch (mtxErr) {
        clients.remove(record.username); // rollback: não deixa cliente "meio criado"
        throw mtxErr;
      }
      startCueDetector(record.username);
      auth.audit(session, 'entrada.criar', record.username, ip);
      sendJson(res, 201, {
        username: record.username,
        displayName: record.displayName,
        passphrase: record.passphrase,
        srtPort: record.srtPort,
        createdAt: record.createdAt,
      });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }

  // Nome, descrição e etiqueta da entrada (o identificador técnico não muda).
  const infoMatch = urlPath.match(/^\/admin\/api\/clients\/([^/]+)\/info$/);
  if (infoMatch && req.method === 'PATCH') {
    const username = decodeURIComponent(infoMatch[1]);
    try {
      const body = await readJsonBody(req);
      clients.updateInfo(username, body);
      auth.audit(session, 'entrada.editar', username, ip);
      sendJson(res, 200, clients.list().find((c) => c.username === username));
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }

  const patchMatch = urlPath.match(/^\/admin\/api\/clients\/([^/]+)$/);
  if (patchMatch && req.method === 'PATCH') {
    const username = decodeURIComponent(patchMatch[1]);
    try {
      const body = await readJsonBody(req);
      const record = clients.updatePassphrase(username, body.passphrase);
      await mediamtxApi.addOrReplacePath(record.username, record.passphrase);
      // O detector antigo está rodando com a passphrase velha -- precisa
      // reiniciar com a nova, senão o TVPlay nunca mais consegue conectar.
      await stopCueDetector(username);
      startCueDetector(username);
      auth.audit(session, 'entrada.senha', username, ip);
      sendJson(res, 200, { username: record.username, passphrase: record.passphrase, srtPort: record.srtPort });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }

  const deleteMatch = urlPath.match(/^\/admin\/api\/clients\/([^/]+)$/);
  if (deleteMatch && req.method === 'DELETE') {
    const username = decodeURIComponent(deleteMatch[1]);
    try {
      await stopCueDetector(username);
      await mediamtxApi.deletePath(username);
      const removed = clients.remove(username);
      if (removed) auth.audit(session, 'entrada.remover', username, ip);
      sendJson(res, removed ? 200 : 404, { ok: removed });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return true;
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, 'http://internal');
  const urlPath = urlObj.pathname;

  if (urlPath === '/branding' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ channelName: CHANNEL_NAME }));
    return;
  }

  if (urlPath === '/admin/login') {
    if (auth.getSession(req)) { res.writeHead(302, { Location: '/admin' }); res.end(); return; }
    serveFile(ADMIN_DIR, '/login.html', req, res);
    return;
  }

  if (urlPath === '/admin' || urlPath === '/admin/' || urlPath === '/admin/fluxo.html') {
    if (!auth.getSession(req)) { res.writeHead(302, { Location: '/admin/login' }); res.end(); return; }
    serveFile(ADMIN_DIR, urlPath === '/admin/fluxo.html' ? '/fluxo.html' : '/index.html', req, res);
    return;
  }

  if (urlPath.startsWith('/admin/api/')) {
    if (await handleAdminApi(req, res, urlPath)) return;
  }

  if (urlPath === '/events') {
    const username = urlObj.searchParams.get('client') || '';
    if (!clients.get(username)) {
      res.writeHead(404);
      res.end('Cliente não encontrado');
      return;
    }
    const state = getState(username);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(`data: ${JSON.stringify({ type: 'hello', history: state.history })}\n\n`);
    state.sseClients.add(res);
    req.on('close', () => state.sseClients.delete(res));
    return;
  }

  if (urlPath === '/history') {
    const username = urlObj.searchParams.get('client') || '';
    if (!clients.get(username)) {
      res.writeHead(404);
      res.end('Cliente não encontrado');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(getState(username).history));
    return;
  }

  if (urlPath.startsWith(HLS_PROXY_PREFIX)) {
    proxyHls(req, res);
    return;
  }

  // Player full-screen sem tabela de cues: streaming.tvtupi.com.br/player/<usuario>.
  // Mesmo sem autenticação da página pública normal -- pensado para signage
  // (TV/monitor dedicado), não navegação manual.
  const playerMatch = urlPath.match(/^\/player\/([a-z0-9][a-z0-9-]{1,30}[a-z0-9])\/?$/);
  if (playerMatch && clients.get(playerMatch[1])) {
    serveFile(PUBLIC_DIR, '/player.html', req, res);
    return;
  }

  // Página pública por cliente: streaming.tvtupi.com.br/<usuario>. Sem
  // autenticação -- serve como vitrine/demonstração para outros clientes.
  const clientMatch = urlPath.match(/^\/([a-z0-9][a-z0-9-]{1,30}[a-z0-9])\/?$/);
  if (clientMatch && clients.get(clientMatch[1])) {
    serveFile(PUBLIC_DIR, '/index.html', req, res);
    return;
  }

  serveFile(PUBLIC_DIR, urlPath === '/' ? '/index.html' : urlPath, req, res);
});

// O MediaMTX não persiste paths criados via Control API entre reinícios (não
// ficam salvos no mediamtx.yml) -- todo boot precisa reprovisionar cada
// cliente cadastrado, ou o relay é rejeitado ("passphrase is missing"/path
// inexistente) mesmo com o cliente existindo localmente. Como os dois
// containers sobem em paralelo, o DNS de "mediamtx" pode não estar pronto
// ainda no primeiro boot (EAI_AGAIN) -- tenta de novo em vez de desistir.
async function reprovisionAndStart(username, attempt = 1) {
  const client = clients.get(username);
  if (!client) return;
  try {
    await mediamtxApi.addOrReplacePath(client.username, client.passphrase);
  } catch (err) {
    console.error(`[${username}] Falha ao reprovisionar path no MediaMTX (tentativa ${attempt}):`, err.message);
    if (attempt < 10) {
      setTimeout(() => reprovisionAndStart(username, attempt + 1), 3000);
      return;
    }
    console.error(`[${username}] Desistindo de reprovisionar após ${attempt} tentativas -- cliente pode não transmitir corretamente.`);
  }
  startCueDetector(username);
}

server.listen(HTTP_PORT, () => {
  console.log(`scte-monitor HTTP em http://0.0.0.0:${HTTP_PORT}`);
  // Cada cliente cadastrado tem um listener SRT permanente dedicado -- sobe
  // no boot para todos, não só sob demanda (o TVPlay pode reconectar a
  // qualquer momento, o listener precisa estar sempre esperando).
  for (const c of clients.list()) reprovisionAndStart(c.username);
});
