/**
 * index.js — WhatsApp → Google Calendar Bot (Baileys edition)
 *
 * Flujo:
 *  1. WhatsApp se conecta vía Baileys (WebSocket nativo, sin browser).
 *  2. Solo se procesan mensajes del grupo configurado en WHATSAPP_GROUP_ID.
 *  3. Groq analiza imágenes, links y texto para detectar anuncios de conciertos.
 *  4. createCalendarEvent() inserta el evento en Google Calendar (con comprobación de duplicados).
 *  5. Se aplica un delay humano (5-12 s) antes de cualquier respuesta al chat.
 *
 * Iniciar: node index.js
 */

'use strict';

require('dotenv').config();

// Añadir timestamp a todos los logs
const _origLog = console.log.bind(console);
console.log = (...args) => _origLog(`[${new Date().toISOString()}]`, ...args);

const path = require('path');
const fs   = require('fs');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
} = require('@whiskeysockets/baileys');
const qrcode             = require('qrcode-terminal');
const pino               = require('pino');
const { google }         = require('googleapis');
const { getAuthenticatedClient } = require('./auth');
const Groq               = require('groq-sdk');

// ─── Variables de entorno ─────────────────────────────────────────────────────
const TIMEZONE    = process.env.TIMEZONE            || 'Europe/Madrid';
const GROUP_ID    = process.env.WHATSAPP_GROUP_ID   || '';
const CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID  || 'primary';
const GROQ_API_KEY = process.env.GROQ_API_KEY       || '';
// Tope de tokens de salida por llamada. Un evento son ~80 tokens; una gira de 15 fechas ~350.
// El tier gratuito de Groq limita a 1000 tokens de salida POR MINUTO (OTPM) y rechaza
// con 429 cualquier petición con max_tokens mayor; 450 permite ~2 llamadas/min.
const GROQ_MAX_TOKENS = 450;
// URL de ping para un monitor externo (p. ej. healthchecks.io). Opcional.
const HEALTHCHECK_URL   = process.env.HEALTHCHECK_URL   || '';

// ─── Configuración modificable por WhatsApp (!config) ────────────────────────
// Prioridad: valor puesto con !config  >  .env  >  valor por defecto.
// Lo cambiado por WhatsApp se guarda en runtime_config.json (en el volumen /data).

const CONFIG_FILE = path.join(__dirname, 'runtime_config.json');

const stripAccents = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

function parseBool(v) {
  const s = String(v).trim().toLowerCase();
  if (['on', 'si', 'sí', 'true', '1', 'yes', 'activo', 'activar'].includes(s))      return true;
  if (['off', 'no', 'false', '0', 'inactivo', 'desactivar'].includes(s))            return false;
  throw new Error('usa *on* u *off*');
}

function parseNumber(min, max, unit) {
  return (v) => {
    const n = Number(String(v).trim().replace(',', '.'));
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`debe ser un número entre ${min} y ${max} ${unit}`);
    return n;
  };
}

const CONFIG_DEFS = {
  ciudad: {
    env: 'DEFAULT_CITY', def: 'León', desc: 'Ciudad por defecto (y ciudad que se extrae en giras)',
    parse: (v) => { const s = String(v).trim(); if (!s || s.length > 50) throw new Error('escribe un nombre de ciudad'); return s; },
  },
  hora: {
    env: 'DEFAULT_TIME', def: '21:00', desc: 'Hora por defecto si el anuncio no la indica',
    parse: (v) => {
      const m = String(v).trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
      if (!m || +m[1] > 23 || +(m[2] || 0) > 59) throw new Error('formato HH:MM, p. ej. 21:00');
      // Igual que en los carteles: "9" o "9:30" = de noche (los conciertos no son de mañana)
      let h = +m[1];
      if (h >= 1 && h <= 11) h += 12;
      return `${String(h).padStart(2, '0')}:${m[2] || '00'}`;
    },
  },
  duracion: {
    env: 'DEFAULT_DURATION_HOURS', def: 2, unit: 'h', desc: 'Duración del evento si no se indica la hora de fin',
    parse: parseNumber(0.5, 12, 'horas'),
  },
  modelo_texto: {
    env: 'GROQ_TEXT_MODEL', def: 'qwen/qwen3.8-27b', desc: 'Modelo de Groq para texto y links',
    parse: (v) => String(v).trim(), validate: validateGroqModel,
  },
  modelo_vision: {
    env: 'GROQ_VISION_MODEL', def: 'qwen/qwen3.8-27b', desc: 'Modelo de Groq para carteles (debe aceptar imágenes)',
    parse: (v) => String(v).trim(), validate: validateGroqModel,
  },
  avisos: {
    env: 'ADMIN_NOTIFY', def: true, desc: 'Avisos en "Mensajes a ti mismo" (arranque, errores, Groq caído)',
    parse: parseBool,
  },
  caducidad: {
    env: 'CONFIRMATION_TTL_MIN', def: 5, unit: 'min', desc: 'Minutos que espera una confirmación',
    parse: parseNumber(1, 120, 'minutos'),
  },
  respuestas: {
    env: 'IGNORED_REPLIES', def: 'carteles',
    desc: 'Contestar cuando no detecta concierto: todo | carteles (solo imágenes y links en el grupo) | no',
    parse: (v) => {
      const s = stripAccents(String(v).trim().toLowerCase());
      if (['todo', 'carteles', 'no'].includes(s)) return s;
      if (['off', 'nada', 'ninguno'].includes(s)) return 'no';
      throw new Error('usa *todo*, *carteles* o *no*');
    },
  },
  confirmar: {
    env: 'REQUIRE_CONFIRMATION', def: true, desc: 'Pedir confirmación antes de agendar (off = agenda directamente)',
    parse: parseBool,
  },
};

// Valores base (.env o por defecto), calculados una vez al arrancar
const configBase = {};
for (const [key, d] of Object.entries(CONFIG_DEFS)) {
  const raw = process.env[d.env];
  configBase[key] = { value: d.def, source: 'por defecto' };
  if (raw !== undefined && raw !== '') {
    try { configBase[key] = { value: d.parse(raw), source: '.env' }; }
    catch (e) { console.warn(`[config] ⚠️  ${d.env}="${raw}" no es válido (${e.message}); uso ${d.def}`); }
  }
}

function loadRuntimeConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return {};
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    // Ignorar claves desconocidas o valores que ya no validan
    const out = {};
    for (const [k, v] of Object.entries(data)) {
      if (!CONFIG_DEFS[k]) continue;
      try { out[k] = CONFIG_DEFS[k].parse(v); }
      catch { console.warn(`[config] ⚠️  Ignoro ${k}=${JSON.stringify(v)} de runtime_config.json`); }
    }
    return out;
  } catch (e) {
    console.warn('[config] ⚠️  No se pudo leer runtime_config.json:', e.message);
    return {};
  }
}

let runtimeConfig = loadRuntimeConfig();

function saveRuntimeConfig() {
  // writeFileSync (no rename) para respetar el symlink al volumen /data
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(runtimeConfig, null, 2));
}

/** Valor efectivo de un parámetro configurable. */
function cfg(key) {
  return key in runtimeConfig ? runtimeConfig[key] : configBase[key].value;
}

function cfgSource(key) {
  return key in runtimeConfig ? 'WhatsApp' : configBase[key].source;
}

function formatCfgValue(key, value = cfg(key)) {
  const d = CONFIG_DEFS[key];
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  return d.unit ? `${value} ${d.unit}` : String(value);
}

/** Cambia un parámetro. Lanza Error con un mensaje legible si el valor no es válido. */
async function setConfig(key, rawValue) {
  const d = CONFIG_DEFS[key];
  const value = d.parse(rawValue);
  if (d.validate) await d.validate(value);
  runtimeConfig[key] = value;
  saveRuntimeConfig();
  console.log(`[config] ⚙️  ${key} = ${formatCfgValue(key)} (por WhatsApp)`);
  return value;
}

function resetConfig(key) {
  delete runtimeConfig[key];
  saveRuntimeConfig();
  console.log(`[config] ⚙️  ${key} restablecido a ${formatCfgValue(key)} (${configBase[key].source})`);
}

if (Object.keys(runtimeConfig).length) {
  console.log(`[config] ⚙️  Valores cambiados por WhatsApp: ${Object.keys(runtimeConfig).map(k => `${k}=${formatCfgValue(k)}`).join(', ')}`);
}

// ─── Logging: consola + archivo + buffer en memoria (para !log) ──────────────
const LOG_FILE        = path.join(__dirname, 'bot.log');
const LOG_BUFFER_SIZE = 300;
const logBuffer       = []; // { ts, level, text }

['log', 'warn', 'error'].forEach((method) => {
  const orig = console[method].bind(console);
  console[method] = (...args) => {
    orig(...args);
    const text = args.map(a =>
      typeof a === 'object' ? JSON.stringify(a) : String(a)
    ).join(' ');
    try { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${text}\n`); } catch { /* disco lleno, etc. */ }
    const trimmed = text.trim();
    if (trimmed) {
      logBuffer.push({ ts: Date.now(), level: method, text: trimmed });
      if (logBuffer.length > LOG_BUFFER_SIZE) logBuffer.shift();
    }
  };
});

const SESSION_DIR = path.join(__dirname, '.baileys_auth');

// ─── Estado del bot (para !estado y monitorización) ──────────────────────────
const botState = {
  startedAt:        Date.now(),
  connection:       'connecting', // connecting | open | closed | loggedOut
  connectedAt:      null,
  disconnectedAt:   null,
  reconnects:       0,
  lastMessageAt:    null, // último mensaje recibido del grupo
  lastEventAt:      null, // último concierto detectado
  eventsDetected:   0,
  eventsCreated:    0,
  errors:           0,
  lastError:        null, // { at, text }
  groqCheck:        null, // { at, ok, details: [{ model, ok, info }] }
};

let currentSock = null; // socket activo (se reemplaza en cada reconexión)
let selfJids    = new Set(); // JIDs de "Mensajes a ti mismo" (número y LID)
let notifyJid   = null;

// ─── Cliente Groq (singleton) ─────────────────────────────────────────────────
const groq = GROQ_API_KEY ? new Groq({ apiKey: GROQ_API_KEY }) : null;

// ─── Deduplicación de mensajes ────────────────────────────────────────────────

const PROCESSED_FILE    = path.join(__dirname, 'processed_messages.json');
const PROCESSED_TTL_DAYS = 7;

function loadProcessedIds() {
  try {
    if (fs.existsSync(PROCESSED_FILE)) {
      return JSON.parse(fs.readFileSync(PROCESSED_FILE, 'utf8'));
    }
  } catch (e) {
    console.warn('[dedup] ⚠️  No se pudo leer processed_messages.json:', e.message);
  }
  return {};
}

function saveProcessedIds(map) {
  const cutoff = Date.now() - PROCESSED_TTL_DAYS * 24 * 60 * 60 * 1000;
  const pruned = Object.fromEntries(
    Object.entries(map).filter(([, ts]) => ts > cutoff)
  );
  try {
    fs.writeFileSync(PROCESSED_FILE, JSON.stringify(pruned));
  } catch (e) {
    console.warn('[dedup] ⚠️  No se pudo guardar processed_messages.json:', e.message);
  }
  return pruned;
}

let processedIds = loadProcessedIds();
console.log(`[dedup] 📋 IDs procesados en caché: ${Object.keys(processedIds).length}`);

// ─── Confirmaciones pendientes ────────────────────────────────────────────────

const confirmationTtlMs = () => cfg('caducidad') * 60 * 1000; // configurable con !config caducidad
const pendingConfirmations = new Map(); // chatId → { eventData, expiresAt }

// ─── Utilidades ───────────────────────────────────────────────────────────────

function humanDelay(minSec = 5, maxSec = 12) {
  const ms = (Math.random() * (maxSec - minSec) + minSec) * 1000;
  console.log(`[bot] ⏳ Delay humano: ${(ms / 1000).toFixed(1)}s`);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toLocalISOString(date, tz = TIMEZONE) {
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: tz,
    year:     'numeric',
    month:    '2-digit',
    day:      '2-digit',
    hour:     '2-digit',
    minute:   '2-digit',
    second:   '2-digit',
    hour12:   false,
  });
  const local = formatter.format(date).replace(' ', 'T');

  const utcDate = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
  const tzDate  = new Date(date.toLocaleString('en-US', { timeZone: tz }));
  const diffMin = (tzDate - utcDate) / 60000;
  const sign    = diffMin >= 0 ? '+' : '-';
  const absDiff = Math.abs(diffMin);
  const hh      = String(Math.floor(absDiff / 60)).padStart(2, '0');
  const mm      = String(absDiff % 60).padStart(2, '0');

  return `${local}${sign}${hh}:${mm}`;
}

/** Desfase (en minutos) de la zona horaria `tz` respecto a UTC en el instante `date`. */
function tzOffsetMinutes(date, tz = TIMEZONE) {
  const utcDate = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
  const tzDate  = new Date(date.toLocaleString('en-US', { timeZone: tz }));
  return (tzDate - utcDate) / 60000;
}

/** Instante correspondiente a "dateStr HH:MM" en la zona `tz`, sea cual sea la zona del servidor. */
function zonedDate(dateStr, timeStr, tz = TIMEZONE) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h, mi]    = timeStr.split(':').map(Number);
  const guess  = new Date(Date.UTC(y, mo - 1, d, h, mi));
  const result = new Date(guess.getTime() - tzOffsetMinutes(guess, tz) * 60000);
  // Corrección por si el cambio de hora cae entre la estimación y el resultado
  const offset2 = tzOffsetMinutes(result, tz);
  return new Date(guess.getTime() - offset2 * 60000);
}

/** Fecha de hoy + `days` en formato YYYY-MM-DD, en la zona configurada. */
function localDateStr(days = 0, tz = TIMEZONE) {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

const isSet = (v) => v && v !== 'null';

// ─── Groq — utilidades compartidas ───────────────────────────────────────────

function concertPrompt(todayStr, extra = '') {
  return (
    `Eres un asistente que detecta y extrae información de anuncios de conciertos y eventos musicales.\n\n` +
    `Hoy es ${todayStr} (zona horaria: ${TIMEZONE}).\n\n` +
    extra +
    `Si el contenido NO es un anuncio de concierto o evento musical, responde exactamente con la palabra: null\n\n` +
    `Si SÍ es un anuncio, responde ÚNICAMENTE con este JSON (sin texto adicional, sin markdown):\n` +
    `{\n` +
    `  "artist": "Nombre del artista o banda (solo el nombre, sin tour ni año)",\n` +
    `  "summary": "Artista / banda — Nombre del tour (si existe)",\n` +
    `  "venue": "Nombre del recinto o null",\n` +
    `  "city": "Ciudad o null",\n` +
    `  "date": "YYYY-MM-DD o null si no se puede determinar",\n` +
    `  "time": "HH:MM o null",\n` +
    `  "endTime": "HH:MM o null"\n` +
    `}\n\n` +
    `Reglas:\n` +
    `- Varios artistas → únelos con " + "\n` +
    `- Fechas relativas → calcúlalas desde hoy\n` +
    `- Sin hora de inicio → usa "${cfg('hora')}"\n` +
    `- Las horas SIN indicador AM/PM son SIEMPRE de noche: "10" = "22:00", "9" = "21:00", "11" = "23:00", "8" = "20:00". Los conciertos nunca son de mañana.\n` +
    `- Si el cartel no menciona ninguna ciudad, asume que el evento es en ${cfg('ciudad')}.\n` +
    `- Fechas sin año → la próxima vez que caigan a partir de hoy.\n` +
    `- Si es una gira con varias ciudades y una de las fechas es en ${cfg('ciudad')}, extrae ÚNICAMENTE la fecha y recinto de ${cfg('ciudad')} con el JSON anterior.\n` +
    `- Si es una gira que NO pasa por ${cfg('ciudad')}, responde ÚNICAMENTE con este JSON compacto, con las fechas en orden (máximo 15):\n` +
    `{"tour": true, "artist": "Nombre del artista", "summary": "Artista — Nombre del tour", "dates": [["YYYY-MM-DD", "Ciudad", "Recinto o null", "HH:MM o null"]]}`
  );
}

const HHMM = /^\d{1,2}:\d{2}$/;

function buildEventFromJson(parsed, description) {
  const dateStr = (isSet(parsed.date) && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date)) ? parsed.date : localDateStr(1);
  const timeStr = (isSet(parsed.time) && HHMM.test(parsed.time)) ? parsed.time : cfg('hora');

  // Las horas se interpretan en TIMEZONE, no en la zona del servidor (el contenedor suele estar en UTC)
  const startDate = zonedDate(dateStr, timeStr);

  let endDate;
  if (isSet(parsed.endTime) && HHMM.test(parsed.endTime)) {
    endDate = zonedDate(dateStr, parsed.endTime);
    if (endDate <= startDate) endDate = new Date(endDate.getTime() + 24 * 60 * 60 * 1000); // acaba pasada la medianoche
  } else {
    endDate = new Date(startDate.getTime() + cfg('duracion') * 60 * 60 * 1000);
  }

  const venue = [parsed.venue, parsed.city].filter(isSet).join(', ');

  return {
    artist:        parsed.artist || null,
    summary:       `[IA] ${parsed.summary || 'Concierto'}`,
    description:   description + (venue ? `\n\nRecinto: ${venue}` : ''),
    startDateTime: toLocalISOString(startDate),
    endDateTime:   toLocalISOString(endDate),
    venue:         venue || null,
  };
}

/** Convierte la respuesta de Groq en un evento o, si es una gira sin fecha en la ciudad, en { type: 'tour' }. */
function interpretParsed(parsed, description) {
  if (parsed?.tour && Array.isArray(parsed.dates)) {
    const dates = parsed.dates
      .map(d => Array.isArray(d) ? { date: d[0], city: d[1], venue: d[2], time: d[3] } : d)
      .filter(d => d && isSet(d.city) && /^\d{4}-\d{2}-\d{2}$/.test(d.date || ''))
      .slice(0, 15);
    if (!dates.length) return null;
    return {
      type:        'tour',
      artist:      parsed.artist || null,
      summary:     parsed.summary || parsed.artist || 'Concierto',
      description,
      dates,
    };
  }
  return buildEventFromJson(parsed, description);
}

function tourDateToEvent(tour, d) {
  return buildEventFromJson(
    { artist: tour.artist, summary: tour.summary, venue: d.venue, city: d.city, date: d.date, time: d.time },
    tour.description
  );
}

function formatShortDate(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('es-ES', {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

function formatTourQuestion(tour) {
  const lines = [
    `🎸 *${tour.summary}*`,
    `Es una gira que no pasa por ${cfg('ciudad')}, pero tiene estas fechas:`,
    ``,
    ...tour.dates.map((d, i) =>
      `${i + 1}. ${formatShortDate(d.date)} — *${d.city}*${isSet(d.venue) ? ` (${d.venue})` : ''}`),
    ``,
    `¿Quieres añadir alguna al calendario? Responde con la ciudad o el número (puedes poner varias, p. ej. _1 y 3_), o *no*.`,
  ];
  return lines.join('\n');
}

const normalizeText = (s) => stripAccents(String(s || '').toLowerCase()).replace(/[^a-z0-9ñ]+/g, ' ').trim();

/** Fechas de la gira que el usuario ha elegido por número o por nombre de ciudad. */
function matchTourDates(replyText, dates) {
  const text   = normalizeText(replyText);
  const tokens = new Set(text.split(' '));
  const picked = new Set();
  for (const n of text.match(/\b\d{1,2}\b/g) || []) {
    const i = Number(n) - 1;
    if (i >= 0 && i < dates.length) picked.add(i);
  }
  dates.forEach((d, i) => {
    const city = normalizeText(d.city);
    if (!city) return;
    // Ciudad completa en el texto, o alguna palabra significativa ("hospitalet" para "L'Hospitalet")
    if (` ${text} `.includes(` ${city} `) || city.split(' ').some(w => w.length >= 4 && tokens.has(w))) picked.add(i);
  });
  return [...picked].sort((a, b) => a - b).map(i => dates[i]);
}

async function handleTourReply(sock, chatId, replyText, pending, quotedMsg) {
  const { tour } = pending;
  const normalized = normalizeText(replyText);
  const reply = async (text) => {
    await humanDelay(1, 3);
    await sock.sendMessage(chatId, { text }, { quoted: quotedMsg }).catch(() => {});
  };

  if (['no', 'n', 'cancelar', 'cancel', 'ninguna', 'nada'].includes(normalized)) {
    pendingConfirmations.delete(chatId);
    console.log('[bot] ❌ Gira descartada por el usuario.');
    return reply('👍 Vale, no añado ninguna fecha.');
  }

  const chosen = matchTourDates(replyText, tour.dates);

  if (!chosen.length) {
    pending.expiresAt = Date.now() + confirmationTtlMs(); // seguir esperando
    if (['si', 's', 'yes', 'y', 'vale', 'ok'].includes(normalized)) {
      return reply('¿Cuál? Responde con la ciudad o el número de la lista.');
    }
    return reply('❓ No reconozco esa ciudad. Responde con una de la lista (o su número), o *no*.');
  }

  pendingConfirmations.delete(chatId);
  console.log(`[bot] 👍 Gira: elegidas ${chosen.map(d => d.city).join(', ')}`);
  for (const d of chosen) {
    await createAndAnnounce(sock, chatId, tourDateToEvent(tour, d), quotedMsg);
  }
}

/** Guarda la gira como pendiente y pregunta qué fechas añadir. */
async function askTour(sock, chatId, tour, quotedMsg, { minDelay, maxDelay } = {}) {
  pendingConfirmations.set(chatId, { tour, expiresAt: Date.now() + confirmationTtlMs() });
  console.log(`[bot] 🎸 Gira sin fecha en ${cfg('ciudad')}: ${tour.summary} (${tour.dates.length} fechas)`);
  await humanDelay(minDelay, maxDelay);
  await sock.sendMessage(chatId, { text: formatTourQuestion(tour) }, { quoted: quotedMsg }).catch(() => {});
}

function formatEventForConfirmation(eventData) {
  const dateStr = eventData.startDateTime.slice(0, 10);
  const timeStr = eventData.startDateTime.slice(11, 16);
  const lines = [
    `🎵 *He detectado este concierto:*`,
    ``,
    `👤 *Artista:* ${eventData.artist || 'Desconocido'}`,
    `📅 *Fecha:* ${dateStr}`,
    `🕐 *Hora:* ${timeStr}`,
  ];
  if (eventData.venue) lines.push(`📍 *Recinto:* ${eventData.venue}`);
  lines.push(``);
  if (calendarName) lines.push(`🗓️ *Calendario:* ${calendarName}`);
  lines.push(``);
  lines.push(`¿Lo añado al calendario? Responde *sí* para confirmar o *no* para cancelar.`);
  lines.push(`Si algo no es correcto, escribe los datos correctos y lo ajustaré.`);
  return lines.join('\n');
}

/** Crea el evento (si no está ya) y lo anuncia en el chat. */
async function createAndAnnounce(sock, chatId, eventData, quotedMsg, { minDelay = 1, maxDelay = 3 } = {}) {
  const existing = await isDuplicateEvent(eventData.summary, eventData.startDateTime, eventData.artist);
  if (existing) {
    const dupMsg =
      `ℹ️ Este evento ya está en el calendario:\n` +
      `*${existing.summary}*\n` +
      `📅 ${eventData.startDateTime.slice(0, 10)}\n` +
      `🔗 ${existing.htmlLink}`;
    await humanDelay(minDelay, maxDelay);
    await sock.sendMessage(chatId, { text: dupMsg }, { quoted: quotedMsg }).catch(() => {});
    return;
  }

  const eventLink = await createCalendarEvent(eventData);
  const successMsg =
    `✅ *Evento agendado:* ${eventData.summary}\n` +
    `📅 *Inicio:* ${eventData.startDateTime}\n` +
    `🔚 *Fin:*   ${eventData.endDateTime}\n` +
    `🔗 ${eventLink}`;
  botState.eventsCreated++;
  console.log('[bot] ✅ Agendado:', eventData.summary);
  await humanDelay(minDelay, maxDelay);
  await sock.sendMessage(chatId, { text: successMsg }, { quoted: quotedMsg }).catch(() => {});
}

async function handleConfirmationReply(sock, chatId, replyText, pending, quotedMsg) {
  if (pending.tour) return handleTourReply(sock, chatId, replyText, pending, quotedMsg);

  const normalized = replyText.toLowerCase().trim();

  if (['sí', 'si', 'yes', 's', 'y'].includes(normalized)) {
    pendingConfirmations.delete(chatId);
    console.log('[bot] 👍 Confirmado por el usuario.');
    await createAndAnnounce(sock, chatId, pending.eventData, quotedMsg);

  } else if (['no', 'n', 'cancelar', 'cancel'].includes(normalized)) {
    pendingConfirmations.delete(chatId);
    console.log('[bot] ❌ Evento cancelado por el usuario.');
    await humanDelay(1, 3);
    await sock.sendMessage(chatId, { text: '❌ Evento cancelado. No se ha añadido nada al calendario.' }, { quoted: quotedMsg }).catch(() => {});

  } else {
    // Tratar como corrección: re-parsear con Groq
    console.log('[bot] ✏️  Procesando corrección del usuario...');
    const correctedEvent = await parseTextWithGroq(replyText);
    if (correctedEvent?.type === 'tour') {
      await askTour(sock, chatId, correctedEvent, quotedMsg, { minDelay: 1, maxDelay: 3 });
    } else if (correctedEvent) {
      pendingConfirmations.set(chatId, { eventData: correctedEvent, expiresAt: Date.now() + confirmationTtlMs() });
      const confirmMsg = `✏️ He actualizado los datos:\n\n${formatEventForConfirmation(correctedEvent)}`;
      await humanDelay(1, 3);
      await sock.sendMessage(chatId, { text: confirmMsg }, { quoted: quotedMsg }).catch(() => {});
    } else {
      await humanDelay(1, 3);
      await sock.sendMessage(chatId, {
        text: '❓ No he podido entender la corrección. Responde *sí* para confirmar, *no* para cancelar, o describe los datos correctos.',
      }, { quoted: quotedMsg }).catch(() => {});
    }
  }
}

function parseGroqResponse(rawText) {
  const clean = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '') // modelos con razonamiento (Qwen, etc.)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  if (clean === '' || /^null\.?$/i.test(clean)) return null;
  try {
    return JSON.parse(clean);
  } catch (err) {
    // Último recurso: extraer el primer objeto JSON del texto
    const match = clean.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw err;
  }
}

function extractUrls(text) {
  return (text || '').match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/g) || [];
}

async function fetchUrlText(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CalendarBot/1.0)' },
      signal: AbortSignal.timeout(12_000),
    });
    const html = await res.text();
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 6000);
  } catch (err) {
    console.warn(`[url] ⚠️  No se pudo descargar "${url}": ${err.message}`);
    return null;
  }
}

// ─── Groq Vision ──────────────────────────────────────────────────────────────

async function parseImageWithGroq(media, captionText = '') {
  if (!groq) throw new Error('GROQ_API_KEY no configurada — no se pueden procesar imágenes.');

  console.log('[vision] 🖼️  Enviando imagen a Groq...');

  const todayStr = new Date().toLocaleDateString('es-ES', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: TIMEZONE,
  });

  const extra  = captionText ? `Pie de foto del mensaje: "${captionText}"\n\n` : '';
  const prompt = concertPrompt(todayStr, extra) + '\n\nAnaliza la imagen adjunta.';

  const response = await groq.chat.completions.create({
    model: cfg('modelo_vision'),
    max_tokens: GROQ_MAX_TOKENS,
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:${media.mimetype};base64,${media.data}` } },
        { type: 'text', text: prompt },
      ],
    }],
  });

  const rawText = (response.choices[0].message.content || '').trim();
  console.log('[vision] 📝 Respuesta:', rawText);

  let parsed;
  try { parsed = parseGroqResponse(rawText); }
  catch (e) { throw new Error(`Respuesta no válida de Groq: ${rawText}`); }

  if (!parsed) return null; // no es un cartel de concierto (no es un error)

  const result = interpretParsed(
    parsed,
    `Agendado desde cartel de WhatsApp.${captionText ? `\n\nPie de foto: "${captionText}"` : ''}`
  );
  console.log('[vision] ✅ Evento:', JSON.stringify(result, null, 2));
  return result;
}

// ─── Groq Texto ───────────────────────────────────────────────────────────────

async function parseTextWithGroq(text) {
  if (!groq) return null;

  console.log('[groq] 📝 Analizando texto...');

  const todayStr = new Date().toLocaleDateString('es-ES', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: TIMEZONE,
  });

  const extra  = `Texto a analizar:\n"${text.slice(0, 3000)}"\n\n`;
  const prompt = concertPrompt(todayStr, extra);

  const response = await groq.chat.completions.create({
    model: cfg('modelo_texto'),
    max_tokens: GROQ_MAX_TOKENS,
    messages: [{ role: 'user', content: prompt }],
  });

  const rawText = (response.choices[0].message.content || '').trim();
  console.log('[groq] 📝 Respuesta:', rawText);

  try {
    const parsed = parseGroqResponse(rawText);
    if (!parsed) return null;
    return interpretParsed(parsed, `Agendado automáticamente desde WhatsApp.\n\nMensaje original:\n"${text.slice(0, 500)}"`);
  } catch {
    console.warn('[groq] ⚠️  Respuesta no parseable, ignorando mensaje.');
    return null;
  }
}

// ─── Google Calendar ──────────────────────────────────────────────────────────

let calendarClient = null;
let calendarName   = null; // nombre legible del calendario, resuelto al arrancar

function getCalendar() {
  if (!calendarClient) {
    const auth     = getAuthenticatedClient();
    calendarClient = google.calendar({ version: 'v3', auth });
  }
  return calendarClient;
}

async function resolveCalendarName() {
  try {
    const res  = await getCalendar().calendars.get({ calendarId: CALENDAR_ID });
    calendarName = res.data.summary || CALENDAR_ID;
    console.log(`[calendar] 📅 Calendario activo: "${calendarName}"`);
  } catch (err) {
    console.warn('[calendar] ⚠️  No se pudo obtener el nombre del calendario:', err.message);
    calendarName = CALENDAR_ID;
  }
}

async function createCalendarEvent(eventData) {
  const calendar = getCalendar();

  const event = {
    summary:     eventData.summary,
    description: eventData.description,
    start: { dateTime: eventData.startDateTime, timeZone: TIMEZONE },
    end:   { dateTime: eventData.endDateTime,   timeZone: TIMEZONE },
    ...(eventData.artist && {
      extendedProperties: { private: { artist: eventData.artist.toLowerCase().trim() } },
    }),
    reminders: {
      useDefault: false,
      overrides: [
        { method: 'popup', minutes: 30 },
        { method: 'email', minutes: 60 },
      ],
    },
  };

  const response = await calendar.events.insert({ calendarId: CALENDAR_ID, resource: event });
  const created  = response.data;

  console.log(`[calendar] ✅ Evento creado: "${created.summary}"`);
  console.log(`[calendar]    Inicio : ${created.start.dateTime}`);
  console.log(`[calendar]    Fin    : ${created.end.dateTime}`);
  console.log(`[calendar]    Link   : ${created.htmlLink}`);

  return created.htmlLink;
}

async function isDuplicateEvent(summary, startDateTime, artist) {
  const calendar = getCalendar();
  // Día completo en TIMEZONE (startDateTime ya viene en hora local con su desfase)
  const dayStart = zonedDate(startDateTime.slice(0, 10), '00:00');
  const dayEnd   = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000 - 1);

  try {
    const res = await calendar.events.list({
      calendarId:   CALENDAR_ID,
      timeMin:      dayStart.toISOString(),
      timeMax:      dayEnd.toISOString(),
      singleEvents: true,
      maxResults:   50,
    });

    const items = res.data.items || [];

    // Comparar por artista guardado en extendedProperties (más robusto)
    if (artist) {
      const artistNorm = artist.toLowerCase().trim();
      const match = items.find(e =>
        e.extendedProperties?.private?.artist === artistNorm
      );
      if (match) {
        console.log(`[calendar] ⚠️  Duplicado por artista: "${match.summary}" (${match.htmlLink})`);
        return match;
      }
    }

    // Fallback: comparar por título completo (eventos creados antes de este cambio)
    const summaryNorm = summary.toLowerCase().trim();
    const match = items.find(e => e.summary?.toLowerCase().trim() === summaryNorm);
    if (match) console.log(`[calendar] ⚠️  Duplicado por título: "${match.summary}" (${match.htmlLink})`);
    return match || null;
  } catch (err) {
    console.warn('[calendar] No se pudo comprobar duplicados:', err.message);
    return null;
  }
}

// ─── Monitorización: utilidades ───────────────────────────────────────────────

function formatAgo(ts) {
  if (!ts) return 'nunca';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60)    return `hace ${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60)    return `hace ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48)    return `hace ${h}h ${m % 60}min`;
  return `hace ${Math.floor(h / 24)}d ${h % 24}h`;
}

function formatClock(ts, withDate = false) {
  const opts = { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
  if (withDate) Object.assign(opts, { day: '2-digit', month: '2-digit' });
  return new Date(ts).toLocaleString('es-ES', opts);
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}: timeout (${ms / 1000}s)`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Valida un modelo antes de guardarlo con !config (no gasta tokens). Lanza Error si no sirve. */
async function validateGroqModel(model) {
  if (!groq) throw new Error('GROQ_API_KEY no configurada');
  let m;
  try {
    m = await withTimeout(groq.models.retrieve(model), 10_000, 'Groq');
  } catch (err) {
    throw new Error(err.status === 404
      ? `el modelo "${model}" no existe en Groq (lista: console.groq.com/docs/models)`
      : `no se pudo comprobar en Groq: ${(err.message || String(err)).slice(0, 100)}`);
  }
  if (m.active === false) throw new Error(`el modelo "${model}" está inactivo en Groq`);
}

/** Comprueba que los modelos configurados existen y están activos en Groq (no gasta tokens). */
async function checkGroqModels() {
  const models  = [...new Set([cfg('modelo_texto'), cfg('modelo_vision')])];
  const details = [];
  for (const model of models) {
    if (!groq) { details.push({ model, ok: false, info: 'GROQ_API_KEY no configurada' }); continue; }
    try {
      const m = await withTimeout(groq.models.retrieve(model), 10_000, 'Groq');
      const ok = m.active !== false;
      details.push({ model, ok, info: ok ? 'activo' : 'modelo inactivo' });
    } catch (err) {
      const info = err.status === 404 ? 'modelo retirado o inexistente' : (err.message || String(err)).slice(0, 120);
      details.push({ model, ok: false, info });
    }
  }
  botState.groqCheck = { at: Date.now(), ok: details.every(d => d.ok), details };
  return botState.groqCheck;
}

/** Comprueba acceso a Google Calendar (detecta token caducado / revocado).
 *  Usa events.list porque el token solo tiene scope calendar.events. */
async function checkCalendar() {
  try {
    await withTimeout(getCalendar().events.list({
      calendarId: CALENDAR_ID, maxResults: 1, timeMin: new Date().toISOString(),
    }), 10_000, 'Calendar');
    return { ok: true, info: `"${calendarName || CALENDAR_ID}"` };
  } catch (err) {
    const msg = err.response?.data?.error_description || err.response?.data?.error?.message || err.message;
    return { ok: false, info: String(msg).slice(0, 120) };
  }
}

// ─── Avisos al administrador ("Mensajes a ti mismo") ─────────────────────────

const notifyThrottle = new Map(); // clave → timestamp del último aviso
const NOTIFY_THROTTLE_MS = 30 * 60 * 1000;

async function notifyAdmin(text, throttleKey = null) {
  if (!cfg('avisos') || !currentSock || !notifyJid || botState.connection !== 'open') return;
  if (throttleKey) {
    const last = notifyThrottle.get(throttleKey);
    if (last && Date.now() - last < NOTIFY_THROTTLE_MS) return;
    notifyThrottle.set(throttleKey, Date.now());
  }
  try {
    await currentSock.sendMessage(notifyJid, { text });
  } catch (err) {
    console.warn('[notify] ⚠️  No se pudo enviar aviso:', err.message);
  }
}

function recordError(context, err) {
  const text = `${context}: ${err?.message || err}`;
  botState.errors++;
  botState.lastError = { at: Date.now(), text };
  console.error(`[bot] ❌ ${text}`);
  notifyAdmin(`⚠️ *Error en el bot*\n${text}\n\nEscribe *!errores* para ver más.`, `err:${text.slice(0, 80)}`);
}

// ─── Comandos de administración (!estado, !log, !errores, !ayuda) ───────────

async function buildStatusMessage({ testMode = false } = {}) {
  const [groqRes, calRes] = await Promise.all([checkGroqModels(), checkCalendar()]);

  const waOk  = testMode || botState.connection === 'open';
  const allOk = waOk && groqRes.ok && calRes.ok;

  const lines = [
    `🤖 *Estado del bot* — ${allOk ? '✅ todo OK' : '⚠️ hay problemas'}`,
    ``,
    `⏱️ Arrancado ${formatAgo(botState.startedAt)} (${formatClock(botState.startedAt, true)})`,
    testMode
      ? `📶 WhatsApp: modo test (servidor HTTP)`
      : `📶 WhatsApp: ${botState.connection === 'open' ? '✅ conectado' : '❌ ' + botState.connection} ${formatAgo(botState.connectedAt)} · ${botState.reconnects} reconexiones`,
  ];

  for (const d of groqRes.details) {
    const role = [d.model === cfg('modelo_texto') && 'texto', d.model === cfg('modelo_vision') && 'visión'].filter(Boolean).join('+');
    lines.push(`🧠 Groq ${role}: ${d.ok ? '✅' : '❌'} ${d.model}${d.ok ? '' : ` — ${d.info}`}`);
  }
  lines.push(`📅 Calendar: ${calRes.ok ? '✅' : '❌'} ${calRes.info}`);
  lines.push(``);
  lines.push(`📨 Último mensaje del grupo: ${formatAgo(botState.lastMessageAt)}`);
  lines.push(`🎵 Conciertos detectados: ${botState.eventsDetected} · agendados: ${botState.eventsCreated}`);
  lines.push(`⏳ Confirmaciones pendientes: ${pendingConfirmations.size}`);
  if (botState.lastError) {
    lines.push(`⚠️ Errores: ${botState.errors} · último ${formatAgo(botState.lastError.at)}:`);
    lines.push(`   ${botState.lastError.text.slice(0, 200)}`);
  } else {
    lines.push(`✅ Sin errores desde el arranque`);
  }
  lines.push(`🩺 Healthcheck externo: ${HEALTHCHECK_URL ? 'configurado' : 'no configurado'}`);
  lines.push(`⚙️ ${cfg('ciudad')} · ${cfg('hora')} · ${formatCfgValue('duracion')} · confirmar ${formatCfgValue('confirmar')} (más en *!config*)`);
  return lines.join('\n');
}

function formatLogLines(entries) {
  if (!entries.length) return '(vacío)';
  const icon = { log: ' ', warn: '⚠', error: '✖' };
  return entries.map(e => {
    const text = e.text.replace(/\s+/g, ' ').slice(0, 180);
    return `${formatClock(e.ts)} ${icon[e.level]} ${text}`;
  }).join('\n');
}

const COMMANDS = {
  estado:  'status', status: 'status', ping: 'status',
  log:     'log',    logs:   'log',
  errores: 'errors', errors: 'errors',
  ayuda:   'help',   help:   'help',
  config:  'config', configuracion: 'config', ajustes: 'config',
};


/** Devuelve { cmd, rawCmd, rawArg, args } si el texto es un comando conocido, o null.
 *  args = todo lo que va detrás del comando (puede tener espacios). */
function parseCommand(body) {
  if (!body || !body.startsWith('!')) return null;
  const [rawCmd = '', ...rest] = body.slice(1).trim().split(/\s+/);
  const cmd = COMMANDS[stripAccents(rawCmd.toLowerCase())];
  return cmd ? { cmd, rawCmd, rawArg: rest[0], args: rest.join(' ') } : null;
}

/** "Duración", "modelo-visión"... → clave de CONFIG_DEFS, o null. */
function configKey(name) {
  const k = stripAccents(String(name || '').toLowerCase()).replace(/-/g, '_');
  return CONFIG_DEFS[k] ? k : null;
}

function buildConfigList() {
  const lines = [`⚙️ *Configuración del bot*`, ``];
  for (const [key, d] of Object.entries(CONFIG_DEFS)) {
    const src = cfgSource(key);
    lines.push(`• *${key}*: ${formatCfgValue(key)}${src === 'WhatsApp' ? ' ✏️' : ''}`);
    lines.push(`   _${d.desc}_`);
  }
  lines.push(``);
  lines.push(`✏️ = cambiado por WhatsApp (se mantiene al reiniciar)`);
  lines.push(``);
  lines.push(`*!config <parámetro> <valor>* — cambiar`);
  lines.push(`*!config reset <parámetro>* — volver al valor del .env`);
  lines.push(`Ej.: _!config hora 21:30_ · _!config confirmar off_`);
  return lines.join('\n');
}

async function handleConfigCommand(args) {
  const parts = (args || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return buildConfigList();

  if (['reset', 'restablecer', 'borrar'].includes(stripAccents(parts[0].toLowerCase()))) {
    const key = configKey(parts[1]);
    if (!key) return `❓ Indica qué parámetro restablecer: ${Object.keys(CONFIG_DEFS).join(', ')}`;
    if (!(key in runtimeConfig)) return `ℹ️ *${key}* ya usa el valor del .env: ${formatCfgValue(key)}`;
    resetConfig(key);
    if (key.startsWith('modelo_')) checkGroqModels().catch(() => {});
    return `↩️ *${key}* restablecido: ${formatCfgValue(key)} (${configBase[key].source})`;
  }

  const key = configKey(parts[0]);
  if (!key) return `❓ Parámetro desconocido: "${parts[0]}". Disponibles: ${Object.keys(CONFIG_DEFS).join(', ')}`;

  const value = parts.slice(1).join(' ');
  if (!value) {
    return `⚙️ *${key}*: ${formatCfgValue(key)} (${cfgSource(key)})\n_${CONFIG_DEFS[key].desc}_\n\nPara cambiarlo: *!config ${key} <valor>*`;
  }

  const before = formatCfgValue(key);
  try {
    await setConfig(key, value);
  } catch (err) {
    return `❌ No he cambiado *${key}*: ${err.message}`;
  }
  if (key.startsWith('modelo_')) checkGroqModels().catch(() => {});
  return `✅ *${key}*: ${before} → *${formatCfgValue(key)}*`;
}

async function handleCommand(sock, chatId, body, quotedMsg, { testMode = false } = {}) {
  const parsed = parseCommand(body);
  if (!parsed) return false;
  const { cmd, rawCmd, rawArg, args } = parsed;

  console.log(`[cmd] 🛠️  Comando recibido: !${rawCmd}${args ? ' ' + args : ''}`);
  let reply;

  if (cmd === 'status') {
    reply = await buildStatusMessage({ testMode });

  } else if (cmd === 'log') {
    const n = Math.min(Math.max(parseInt(rawArg) || 20, 1), 80);
    // Excluir las propias líneas del comando para no ensuciar la salida
    const entries = logBuffer.filter(e => !e.text.startsWith('[cmd]')).slice(-n);
    reply = `📜 *Últimas ${entries.length} líneas del log*\n\`\`\`\n${formatLogLines(entries)}\n\`\`\``;

  } else if (cmd === 'errors') {
    const n = Math.min(Math.max(parseInt(rawArg) || 15, 1), 50);
    const entries = logBuffer.filter(e => e.level !== 'log').slice(-n);
    reply = entries.length
      ? `⚠️ *Últimos ${entries.length} avisos/errores*\n\`\`\`\n${formatLogLines(entries)}\n\`\`\``
      : `✅ No hay avisos ni errores en el log reciente (${logBuffer.length} líneas en memoria).`;

  } else if (cmd === 'config') {
    reply = await handleConfigCommand(args);

  } else {
    reply =
      `🛠️ *Comandos del bot*\n` +
      `*!estado* — estado de WhatsApp, Groq y Calendar (comprobación en directo)\n` +
      `*!log [N]* — últimas N líneas del log (por defecto 20, máx. 80)\n` +
      `*!errores [N]* — últimos avisos y errores\n` +
      `*!config* — ver y cambiar parámetros (ciudad, hora, modelos...)\n` +
      `*!ayuda* — esta ayuda`;
  }

  await humanDelay(1, 3);
  await sock.sendMessage(chatId, { text: reply }, { quoted: quotedMsg }).catch(err =>
    console.warn('[cmd] ⚠️  No se pudo responder:', err.message)
  );
  return true;
}

// ─── Monitorización periódica + healthcheck externo ──────────────────────────

const HEALTHCHECK_INTERVAL_MS = 5 * 60 * 1000;
const GROQ_CHECK_INTERVAL_MS  = 60 * 60 * 1000;

async function pingHealthcheck() {
  if (!HEALTHCHECK_URL) return;
  // Si WhatsApp no está conectado NO se hace ping → el monitor externo avisa al vencer el plazo
  if (botState.connection !== 'open') return;
  const groqFailed = botState.groqCheck && !botState.groqCheck.ok;
  const url  = HEALTHCHECK_URL.replace(/\/+$/, '') + (groqFailed ? '/fail' : '');
  const body = groqFailed
    ? 'Groq: ' + botState.groqCheck.details.filter(d => !d.ok).map(d => `${d.model} (${d.info})`).join(', ')
    : 'ok';
  try {
    await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    console.warn('[health] ⚠️  Ping fallido:', err.message);
  }
}

async function periodicGroqCheck() {
  const wasOk = botState.groqCheck ? botState.groqCheck.ok : true;
  const res   = await checkGroqModels();
  if (!res.ok) {
    const bad = res.details.filter(d => !d.ok).map(d => `• ${d.model}: ${d.info}`).join('\n');
    console.error(`[groq] ❌ Problema con los modelos:\n${bad}`);
    if (wasOk) notifyAdmin(`🧠❌ *Groq no funciona*\n${bad}\n\nCámbialo con *!config modelo_texto <modelo>* / *!config modelo_vision <modelo>*.`);
  } else if (!wasOk) {
    console.log('[groq] ✅ Modelos de nuevo operativos.');
    notifyAdmin('🧠✅ Groq vuelve a funcionar.');
  }
  await pingHealthcheck();
}

let monitoringStarted = false;
function startMonitoring() {
  if (monitoringStarted) return;
  monitoringStarted = true;
  setInterval(pingHealthcheck, HEALTHCHECK_INTERVAL_MS).unref();
  setInterval(periodicGroqCheck, GROQ_CHECK_INTERVAL_MS).unref();
}

process.on('unhandledRejection', (reason) => recordError('Promesa no gestionada', reason));

// ─── Procesamiento de mensajes ────────────────────────────────────────────────

/** Marca un mensaje como procesado. Devuelve false si ya lo estaba. */
const botSentIds = new Set(); // IDs de mensajes enviados por el propio bot
function rememberBotMessage(id) {
  botSentIds.add(id);
  if (botSentIds.size > 500) botSentIds.delete(botSentIds.values().next().value);
}

function markProcessed(msgId) {
  if (!msgId) return true;
  if (processedIds[msgId]) {
    console.log(`[dedup] ⏭️  Mensaje ya procesado, ignorando: ${msgId}`);
    return false;
  }
  processedIds[msgId] = Date.now();
  processedIds = saveProcessedIds(processedIds);
  return true;
}

// ─── Respuestas cuando no hay concierto (o algo falla) ────────────────────────

const FUNNY_REPLIES = {
  imagen: [
    '🤔 Bonita imagen, pero no veo ningún concierto ahí.',
    '🖼️ He mirado el cartel con lupa y no encuentro ni grupo ni fecha. ¿Seguro que es un concierto?',
    '🎨 Esto lo cuelgo en el salón, pero en el calendario no.',
    '👀 Si ahí hay un concierto, está muy bien escondido.',
  ],
  link: [
    '🔗 Me he leído la página entera y no he encontrado ningún concierto. Ni uno.',
    '🕵️ He seguido el enlace y por ahí no suena nada de música.',
    '📄 Mucho texto, cero conciertos. ¿Me pasas el cartel?',
  ],
  texto: [
    '🤷 No sé qué quieres que haga con eso.',
    '🎵 No me suena a concierto… y eso que tengo buen oído.',
    '🤔 ¿Eso es un concierto? Porque a mí no me lo parece.',
    '📅 No encuentro nada que apuntar. Prueba con grupo, fecha y sitio.',
  ],
  descarga: [
    '📵 No he podido descargar la imagen. ¿Me la mandas otra vez?',
    '🖼️💨 La imagen se me ha escapado. Prueba a enviarla de nuevo (mejor que reenviarla).',
  ],
  saturado: [
    '😮‍💨 Voy sin aliento: demasiados carteles seguidos. Mándamelo otra vez en un minuto.',
    '🧠🔥 Se me ha recalentado el cerebro. Dame un minuto y vuelve a enviarlo.',
  ],
  error: [
    '💥 Algo ha petado mientras lo procesaba. Prueba otra vez en un rato.',
    '🤕 Me he tropezado con este mensaje. Inténtalo de nuevo más tarde.',
  ],
};

/** ¿Contestar cuando un mensaje de este tipo no da concierto? (config "respuestas") */
function shouldReplyIgnored(kind, isSelfChat) {
  const mode = cfg('respuestas');
  if (mode === 'no') return false;
  if (isSelfChat || mode === 'todo') return true;
  return kind !== 'texto'; // "carteles": en el grupo, solo imágenes y links
}

async function replyFunny(ctx, category) {
  if (!ctx || !shouldReplyIgnored(ctx.kind, ctx.isSelfChat)) return;
  const options = FUNNY_REPLIES[category];
  const text = options[Math.floor(Math.random() * options.length)];
  console.log(`[bot] 💬 Respuesta "${category}": ${text}`);
  await humanDelay(2, 5);
  await ctx.sock.sendMessage(ctx.chatId, { text }, { quoted: ctx.msg }).catch(() => {});
}

async function handleMessage(sock, msg, { testMode = false } = {}) {
  let ctx = null; // datos para contestar si algo falla
  try {
    const { key, message: waMessage, pushName } = msg;

    if (!waMessage) return; // status updates, reacciones, etc.

    const chatId = key.remoteJid;
    const fromMe = key.fromMe;

    // ── Filtro: solo el grupo vigilado o el chat "Mensajes a ti mismo" ────────
    const isGroup    = !!GROUP_ID && chatId === GROUP_ID;
    const isSelfChat = selfJids.has(chatId);
    if (!isGroup && !isSelfChat) return;

    // ── Ignorar las respuestas que envía el propio bot ───────────────────────
    if (botSentIds.has(key.id)) return;

    // ── Extraer body y tipo ───────────────────────────────────────────────────
    const isImage = !!waMessage.imageMessage;
    const body = (
      waMessage.conversation ||
      waMessage.extendedTextMessage?.text ||
      (isImage ? waMessage.imageMessage?.caption : '') ||
      ''
    ).trim();

    // ── Comandos (!estado, !log...) — solo desde "Mensajes a ti mismo" ───────
    // En el grupo se ignoran en silencio (el log expone nombres de tus grupos).
    // Las respuestas del bot nunca empiezan por "!", así que no hay bucles.
    if (!isImage && parseCommand(body)) {
      if (!isSelfChat && !testMode) {
        console.log(`[cmd] 🚫 Comando ignorado en el grupo: ${body.slice(0, 30)}`);
        return;
      }
      if (markProcessed(key.id)) await handleCommand(sock, chatId, body, msg, { testMode });
      return;
    }

    // Stickers, audios, reacciones, ediciones...: nada que analizar
    if (!isImage && !body) return;

    // En "Mensajes a ti mismo" también se procesan carteles/textos (útil para probar).
    // Los mensajes tuyos (fromMe) se procesan: las respuestas del bot ya se filtraron arriba.

    // ── Deduplicación ─────────────────────────────────────────────────────────
    if (!markProcessed(key.id)) return;

    botState.lastMessageAt = Date.now();

    const senderName = pushName || (fromMe ? 'Tú' : 'Desconocido');
    const urls       = extractUrls(body);
    const typeLabel  = isImage ? '🖼️  imagen' : (urls.length ? '🔗 link' : '📝 texto');

    console.log(`\n[bot] 📨 ${senderName} | ${typeLabel} | "${body.slice(0, 60)}"`);

    ctx = { sock, chatId, msg, isSelfChat, kind: isImage ? 'imagen' : (urls.length ? 'link' : 'texto') };

    // ── Comprobar si hay una confirmación pendiente ───────────────────────────
    const pending = pendingConfirmations.get(chatId);
    if (pending) {
      if (Date.now() > pending.expiresAt) {
        pendingConfirmations.delete(chatId);
        console.log('[bot] ⏰ Confirmación expirada, procesando como nuevo mensaje.');
      } else {
        await handleConfirmationReply(sock, chatId, body, pending, msg);
        return;
      }
    }

    // ── Extraer datos del evento ──────────────────────────────────────────────
    let eventData = null;

    if (isImage) {
      // reuploadRequest: si la imagen ya no está en el servidor de WhatsApp
      // (p. ej. un cartel reenviado antiguo), pide al móvil que la vuelva a subir.
      const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
        logger:          pino({ level: 'silent' }),
        reuploadRequest: sock.updateMediaMessage,
      }).catch(err => {
        console.log(`[bot] ⚠️  No se pudo descargar la imagen: ${err.message}`);
        return null;
      });
      if (!buffer) { await replyFunny(ctx, 'descarga'); return; }
      const mimetype = waMessage.imageMessage.mimetype || 'image/jpeg';
      const media    = { data: buffer.toString('base64'), mimetype };
      eventData = await parseImageWithGroq(media, body);

    } else if (urls.length > 0) {
      console.log(`[bot] 🔗 Descargando URL: ${urls[0]}`);
      const pageText    = await fetchUrlText(urls[0]);
      const contextText = pageText
        ? `${body}\n\n--- Contenido de la página ---\n${pageText}`
        : body;
      eventData = await parseTextWithGroq(contextText);

    } else {
      eventData = await parseTextWithGroq(body);
    }

    if (!eventData) {
      console.log('[bot] ℹ️  No es un anuncio de concierto.');
      await replyFunny(ctx, ctx.kind);
      return;
    }

    botState.eventsDetected++;
    botState.lastEventAt = Date.now();

    // ── Gira que no pasa por la ciudad configurada: preguntar qué fecha añadir ─
    if (eventData.type === 'tour') {
      await askTour(sock, chatId, eventData, msg);
      return;
    }

    // ── Comprobar duplicado antes de pedir confirmación ───────────────────────
    const existing = await isDuplicateEvent(eventData.summary, eventData.startDateTime, eventData.artist);
    if (existing) {
      const dupMsg =
        `ℹ️ Este evento ya está en el calendario:\n` +
        `*${existing.summary}*\n` +
        `📅 ${eventData.startDateTime.slice(0, 10)}\n` +
        `🔗 ${existing.htmlLink}`;
      console.log('[bot] ℹ️  Duplicado —', existing.summary);
      await humanDelay(2, 4);
      await sock.sendMessage(chatId, { text: dupMsg }, { quoted: msg }).catch(() => {});
      return;
    }

    // ── Sin confirmación (!config confirmar off): agendar directamente ────────
    if (!cfg('confirmar')) {
      await createAndAnnounce(sock, chatId, eventData, msg, { minDelay: 5, maxDelay: 12 });
      return;
    }

    // ── Pedir confirmación al usuario ─────────────────────────────────────────
    pendingConfirmations.set(chatId, { eventData, expiresAt: Date.now() + confirmationTtlMs() });
    const confirmMsg = formatEventForConfirmation(eventData);
    console.log('[bot] ❓ Pidiendo confirmación para:', eventData.summary);
    await humanDelay();
    await sock.sendMessage(chatId, { text: confirmMsg }, { quoted: msg }).catch(() => {});

  } catch (err) {
    recordError('Procesando mensaje', err);
    await replyFunny(ctx, err?.status === 429 ? 'saturado' : 'error');
  }
}

// ─── Monitor de IPs de Groq ───────────────────────────────────────────────────


// ─── WhatsApp Client (Baileys) ────────────────────────────────────────────────

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth:               state,
    printQRInTerminal:  false,
    logger:             pino({ level: 'silent' }),
    // Necesario para retransmisión de mensajes offline
    getMessage: async () => ({ conversation: '' }),
  });

  // Registrar los IDs de lo que envía el bot, para no procesar sus propias respuestas
  // (el bot usa tu número, así que tus mensajes también llegan como fromMe).
  const rawSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const sent = await rawSendMessage(...args);
    if (sent?.key?.id) rememberBotMessage(sent.key.id);
    return sent;
  };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n[whatsapp] 📱 Escanea este QR con tu WhatsApp:');
      qrcode.generate(qr, { small: true });
      console.log('[whatsapp] El QR expira en ~20 segundos.\n');
    }

    if (connection === 'open') {
      const isFirstConnection = !botState.connectedAt;
      const downtimeMs = botState.disconnectedAt ? Date.now() - botState.disconnectedAt : 0;

      currentSock = sock;
      botState.connection     = 'open';
      botState.connectedAt    = Date.now();
      botState.disconnectedAt = null;

      // JIDs del chat "Mensajes a ti mismo" (número de teléfono y LID)
      notifyJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
      selfJids  = new Set([sock.user?.id, sock.user?.lid].filter(Boolean).map(jidNormalizedUser));

      await resolveCalendarName();
      console.log('\n[whatsapp] ✅ Bot conectado y listo.');
      console.log(`[whatsapp]    Grupo vigilado  : ${GROUP_ID || '(ninguno configurado)'}`);
      console.log(`[whatsapp]    Calendario      : ${calendarName || CALENDAR_ID}`);
      console.log(`[whatsapp]    Groq            : texto=${cfg('modelo_texto')} visión=${cfg('modelo_vision')}`);
      console.log(`[whatsapp]    Avisos admin    : ${cfg('avisos') ? notifyJid : 'desactivados'}`);
      console.log('[whatsapp]    Escuchando mensajes...\n');

      if (isFirstConnection) {
        const groqRes = await checkGroqModels();
        const groqLine = groqRes.ok
          ? `🧠 Groq: ✅ ${[...new Set([cfg('modelo_texto'), cfg('modelo_vision')])].join(', ')}`
          : `🧠 Groq: ❌ ${groqRes.details.filter(d => !d.ok).map(d => `${d.model} (${d.info})`).join(', ')}`;
        if (!groqRes.ok) console.error(`[groq] ❌ ${groqLine}`);
        notifyAdmin(`✅ *Bot de conciertos arrancado*\n${groqLine}\n📅 Calendar: ${calendarName}\n\nEscribe *!estado* aquí o en el grupo para comprobarlo.`);
        startMonitoring();
        pingHealthcheck();
      } else if (downtimeMs > 2 * 60 * 1000) {
        notifyAdmin(`🔄 Bot reconectado a WhatsApp tras ${Math.round(downtimeMs / 60000)} min desconectado.`);
      }

      // Listar grupos disponibles para facilitar la configuración de WHATSAPP_GROUP_ID
      try {
        const chats = await sock.groupFetchAllParticipating();
        const groups = Object.values(chats);
        console.log(`[whatsapp] 📋 Grupos disponibles (${groups.length}):`);
        groups.forEach(g => {
          const marker = g.id === GROUP_ID ? ' ← VIGILADO' : '';
          console.log(`[whatsapp]    ${g.id}  "${g.subject}"${marker}`);
        });
        console.log('');
      } catch (err) {
        console.warn('[whatsapp] ⚠️  No se pudieron listar los grupos:', err.message);
      }
    }

    if (connection === 'close') {
      const code            = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.warn(`[whatsapp] ⚠️  Conexión cerrada (código: ${code}). Reconectar: ${shouldReconnect}`);
      if (sock === currentSock || !currentSock) {
        botState.connection = shouldReconnect ? 'closed' : 'loggedOut';
        botState.disconnectedAt = botState.disconnectedAt || Date.now();
      }
      if (shouldReconnect) {
        botState.reconnects++;
        setTimeout(() => startBot().catch(err => recordError('Reconectando a WhatsApp', err)), 5_000);
      } else {
        console.error('[whatsapp] ❌ Sesión cerrada (loggedOut). Borra .baileys_auth/ y reinicia.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      await handleMessage(sock, msg);
    }
  });

  return sock;
}

// ─── Arranque ─────────────────────────────────────────────────────────────────

console.log('╔══════════════════════════════════════════╗');
console.log('║   WhatsApp → Google Calendar Bot  v2.0  ║');
console.log('║            (Baileys — sin browser)       ║');
console.log('╚══════════════════════════════════════════╝\n');

try {
  getCalendar();
  console.log('[startup] ✅ Credenciales de Google Calendar cargadas.\n');
} catch (err) {
  console.error('[startup] ❌', err.message);
  process.exit(1);
}

// ─── Servidor HTTP de pruebas ─────────────────────────────────────────────────
// Solo activo si TEST_PORT está definido en .env
if (process.env.TEST_PORT) {
  const http = require('http');
  const PORT = parseInt(process.env.TEST_PORT);

  http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/status') {
      const text = await buildStatusMessage({ testMode: !!process.env.TEST_ONLY });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: botState, text }, null, 2));
      return;
    }

    if (req.method === 'GET' && req.url === '/pending') {
      // Endpoint auxiliar: muestra confirmaciones pendientes
      const state = {};
      for (const [chatId, p] of pendingConfirmations.entries()) {
        const expiresIn = Math.round((p.expiresAt - Date.now()) / 1000) + 's';
        state[chatId] = p.tour
          ? { tour: p.tour.summary, dates: p.tour.dates, expiresIn }
          : {
              summary: p.eventData.summary,
              date:    p.eventData.startDateTime.slice(0, 10),
              time:    p.eventData.startDateTime.slice(11, 16),
              venue:   p.eventData.venue,
              expiresIn,
            };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pending: state }, null, 2));
      return;
    }

    if (req.method !== 'POST' || req.url !== '/test') {
      res.writeHead(200);
      res.end('WhatsApp Bot — test server.\n  POST /test {"text":"..."}\n  GET  /pending\n  GET  /status');
      return;
    }

    let raw = '';
    req.on('data', chunk => raw += chunk);
    req.on('end', async () => {
      try {
        const { text = '' } = JSON.parse(raw || '{}');

        const botResponses = [];

        // Objeto mínimo que imita un mensaje de Baileys
        const fakeMsg = {
          key: {
            remoteJid: GROUP_ID || 'TEST_GROUP@g.us',
            fromMe:    false,
            id:        `TEST_${Date.now()}`,
          },
          message:  { conversation: text },
          pushName: '🧪 TestUser',
        };

        // Sock falso que captura las respuestas del bot
        const fakeSock = {
          sendMessage: async (_jid, payload) => {
            const t = payload.text || JSON.stringify(payload);
            console.log('\n[test] 🤖 Bot:\n' + t + '\n');
            botResponses.push(t);
          },
        };

        console.log(`\n[test] 👤 Usuario: "${text.slice(0, 100)}"`);
        await handleMessage(fakeSock, fakeMsg, { testMode: true });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, botResponses }, null, 2));
      } catch (err) {
        console.error('[test] ❌', err.message);
        res.writeHead(500);
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  }).listen(PORT, () => {
    console.log(`[test] 🧪 Servidor de pruebas en http://localhost:${PORT}`);
    console.log(`[test]    POST /test {"text":"..."}  — enviar mensaje`);
    console.log(`[test]    GET  /pending              — ver confirmaciones pendientes`);
    console.log(`[test]    GET  /status               — estado del bot\n`);
  });
}

if (process.env.TEST_ONLY) {
  console.log('[startup] 🧪 Modo TEST_ONLY activo — sin conexión a WhatsApp.\n');
  resolveCalendarName();
} else {
  startBot().catch(err => {
    console.error('[startup] ❌ Error fatal al iniciar Baileys:', err.message);
    process.exit(1);
  });
}
