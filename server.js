import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load local .env if present (without overriding existing runtime env vars)
(function loadLocalDotEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // ignore local .env read errors
  }
})();

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const HTML_PATH = path.join(__dirname, 'app.html');
const ICON_PATH = path.join(__dirname, 'app_icon.ico');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SQLJS_DIST_DIR = path.join(__dirname, 'node_modules', 'sql.js', 'dist');

const app = express();

// In-memory store (replaces local desktop SQLite/disk files for ephemeral cloud runtime)
const databases = new Map();
let activeDbFile = 'farm_accounts.db';

function createEmptyDbState(dbFile) {
  const baseName = path.basename(dbFile, path.extname(dbFile)) || 'farm_accounts';
  return {
    dbFile,
    dbPath: `/memory/${dbFile}`,
    rawBytes: null,
    backups: [],
    data: {
      entries: [],
      purchases: [],
      treasury_general: [],
      treasury_bank: [],
      treasury_d360: [],
      customTreasuries: [],
      butcheryLedgers: {},
      settings: { masterFileName: baseName },
    },
  };
}

const DATA_PERSIST_DIR = path.join(__dirname, '.farm_accounts_data');
const BACKUPS_ROOT_DIR = path.join(DATA_PERSIST_DIR, 'backups');

function sanitizeFolderSegment(raw, fallback = 'backup') {
  const base = path.basename(String(raw || '').trim().replace(/^["']|["']$/g, ''));
  const clean = base
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (clean || fallback).slice(0, 120);
}

// Pure-Node ZIP archive builder (UTF-8 filenames supported via general purpose bit 11)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function calcCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const yr = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((yr - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = dosDateTime(new Date());

  for (const item of entries) {
    const nameBuf = Buffer.from(String(item.name || '').replace(/\\/g, '/'), 'utf8');
    const isDir = Boolean(item.isDir || String(item.name || '').endsWith('/'));
    const rawBuf = isDir ? Buffer.alloc(0) : (Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || ''));
    const crc = isDir ? 0 : calcCrc32(rawBuf);
    const compressed = isDir ? Buffer.alloc(0) : zlib.deflateRawSync(rawBuf);
    const method = isDir ? 0 : 8;
    const extAttr = isDir ? 0x10 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(now.dosTime, 10);
    localHeader.writeUInt16LE(now.dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(now.dosTime, 12);
    centralHeader.writeUInt16LE(now.dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(extAttr, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function getPersistFilePath(dbFile) {
  const safe = sanitizeDbFileName(dbFile).replace(/\.(db|sqlite|sqlite3)$/i, '');
  return path.join(DATA_PERSIST_DIR, `${safe}.state.json`);
}

function loadPersistedDbState(db) {
  try {
    const filePath = getPersistFilePath(db.dbFile);
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    db.data.entries = normalizeEntries(parsed.entries);
    db.data.purchases = normalizeEntries(parsed.purchases);
    db.data.treasury_general = normalizeEntries(parsed.treasury_general);
    db.data.treasury_bank = normalizeEntries(parsed.treasury_bank);
    db.data.treasury_d360 = normalizeEntries(parsed.treasury_d360);
    db.data.customTreasuries = Array.isArray(parsed.customTreasuries)
      ? parsed.customTreasuries
          .filter((ct) => ct && ct.key && ct.name)
          .map((ct) => ({ key: String(ct.key), name: String(ct.name), entries: normalizeEntries(ct.entries) }))
      : [];
    const bl = {};
    if (parsed.butcheryLedgers && typeof parsed.butcheryLedgers === 'object') {
      for (const [k, v] of Object.entries(parsed.butcheryLedgers)) {
        if (String(k).startsWith('butchery_')) bl[k] = normalizeEntries(v);
      }
    }
    db.data.butcheryLedgers = bl;
    if (parsed.settings && typeof parsed.settings === 'object') {
      db.data.settings = { ...db.data.settings, ...parsed.settings };
    }
  } catch {
    // Ignore disk read error and keep in-memory state
  }
}

function savePersistedDbState(db) {
  try {
    if (!fs.existsSync(DATA_PERSIST_DIR)) {
      fs.mkdirSync(DATA_PERSIST_DIR, { recursive: true });
    }
    const filePath = getPersistFilePath(db.dbFile);
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(db.data), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Ignore read-only filesystem errors gracefully
  }
}

function getActiveDb() {
  if (!databases.has(activeDbFile)) {
    const state = createEmptyDbState(activeDbFile);
    loadPersistedDbState(state);
    databases.set(activeDbFile, state);
  }
  return databases.get(activeDbFile);
}

function sanitizeDbFileName(raw) {
  const base = path.basename(String(raw || '').trim().replace(/^["']|["']$/g, ''));
  let clean = base.replace(/[\\/:*?"<>|]+/g, '_').trim();
  if (!clean) clean = 'farm_accounts.db';
  if (!/\.(db|sqlite|sqlite3)$/i.test(clean)) {
    clean += '.db';
  }
  return clean;
}

function toNumber(val) {
  if (val === null || val === undefined || val === '') return 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function normalizeEntries(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      date: String(r.date ?? ''),
      day: String(r.day ?? ''),
      customer: String(r.customer ?? ''),
      description: String(r.description ?? ''),
      debit: toNumber(r.debit),
      credit: toNumber(r.credit),
    }));
}

function formatStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

// In-memory HTML source overrides for /api/app-source/*
let customHtmlBuffer = null;
const htmlVersionStack = [];

function getActiveHtmlBuffer() {
  if (customHtmlBuffer) return customHtmlBuffer;
  return fs.readFileSync(HTML_PATH);
}

// Route-specific body parsers
const jsonParser = express.json({ limit: '50mb' });
const rawParser = express.raw({ type: '*/*', limit: '50mb' });

app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// PWA Manifest, Service Worker, and Icons
app.get(['/manifest.webmanifest', '/manifest.json'], (req, res) => {
  const manifestPath = path.join(PUBLIC_DIR, 'manifest.webmanifest');
  if (!fs.existsSync(manifestPath)) {
    return res.status(404).json({ ok: false, error: 'Manifest not found' });
  }
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  return res.sendFile(manifestPath);
});

app.get('/sw.js', (req, res) => {
  const swPath = path.join(PUBLIC_DIR, 'sw.js');
  if (!fs.existsSync(swPath)) {
    return res.status(404).end();
  }
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache');
  return res.sendFile(swPath);
});

if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR, { maxAge: '1h' }));
}

app.get('/api/download-desktop-html', (req, res) => {
  if (!fs.existsSync(HTML_PATH)) {
    return res.status(404).json({ ok: false, error: 'app.html not found' });
  }
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  const originUrl = host ? `${proto}://${host}` : '';
  let htmlText = getActiveHtmlBuffer().toString('utf8');
  if (originUrl && htmlText.includes('</head>')) {
    const safeOrigin = JSON.stringify(originUrl);
    htmlText = htmlText.replace('</head>', `  <script>window.__FARM_API_BASE__ = ${safeOrigin};</script>\n</head>`);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="FarmAccounts-Desktop.html"');
  return res.send(htmlText);
});

// Static UI & Assets
app.get(['/', '/index.html'], (req, res) => {
  if (!fs.existsSync(HTML_PATH)) {
    return res.status(404).json({ ok: false, error: 'app.html not found' });
  }
  const content = getActiveHtmlBuffer();
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(content);
});

app.get(['/favicon.ico', '/app_icon.ico'], (req, res) => {
  if (fs.existsSync(ICON_PATH)) {
    res.setHeader('Content-Type', 'image/x-icon');
    return res.sendFile(ICON_PATH);
  }
  return res.status(204).end();
});

app.get('/vendor/sql-wasm.js', (req, res) => {
  const filePath = path.join(SQLJS_DIST_DIR, 'sql-wasm.js');
  if (fs.existsSync(filePath)) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    return res.sendFile(filePath);
  }
  return res.status(404).end();
});

app.get('/vendor/sql-wasm.wasm', (req, res) => {
  const filePath = path.join(SQLJS_DIST_DIR, 'sql-wasm.wasm');
  if (fs.existsSync(filePath)) {
    res.setHeader('Content-Type', 'application/wasm');
    return res.sendFile(filePath);
  }
  return res.status(404).end();
});

// Health & Bootstrap APIs
app.get('/api/health', (req, res) => {
  const db = getActiveDb();
  res.json({
    ok: true,
    engine: 'sqlite3',
    dbFile: db.dbFile,
    dbPath: db.dbPath,
  });
});

app.get('/api/bootstrap', (req, res) => {
  const db = getActiveDb();
  const baseName = path.basename(db.dbFile, path.extname(db.dbFile));
  res.json({
    ok: true,
    engine: 'sqlite3',
    linked: true,
    fileName: db.data.settings?.masterFileName || baseName,
    dbFile: db.dbFile,
    dbPath: db.dbPath,
    fileUrl: '',
    entries: db.data.entries,
    purchases: db.data.purchases,
    treasury_general: db.data.treasury_general,
    treasury_bank: db.data.treasury_bank,
    treasury_d360: db.data.treasury_d360,
    customTreasuries: db.data.customTreasuries,
    butcheryLedgers: db.data.butcheryLedgers || {},
    settings: db.data.settings,
  });
});

app.post('/api/save-all', jsonParser, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const db = getActiveDb();

  const entries = normalizeEntries(body.entries);
  const purchases = normalizeEntries(body.purchases);
  const treasury_general = normalizeEntries(body.treasury_general);
  const treasury_bank = normalizeEntries(body.treasury_bank);
  const treasury_d360 = normalizeEntries(body.treasury_d360);

  let customCount = 0;
  const customTreasuries = [];
  if (Array.isArray(body.customTreasuries)) {
    for (const ct of body.customTreasuries) {
      if (!ct || typeof ct !== 'object') continue;
      const key = String(ct.key || '').trim();
      const name = String(ct.name || '').trim();
      if (!key || !name) continue;
      const ctEntries = normalizeEntries(ct.entries);
      customCount += ctEntries.length;
      customTreasuries.push({ key, name, entries: ctEntries });
    }
  }

  let butcheryCount = 0;
  const butcheryLedgers = {};
  if (body.butcheryLedgers && typeof body.butcheryLedgers === 'object') {
    for (const [bKey, bArr] of Object.entries(body.butcheryLedgers)) {
      if (!String(bKey || '').startsWith('butchery_')) continue;
      const normArr = normalizeEntries(bArr);
      butcheryLedgers[bKey] = normArr;
      butcheryCount += normArr.length;
    }
  }

  db.data.entries = entries;
  db.data.purchases = purchases;
  db.data.treasury_general = treasury_general;
  db.data.treasury_bank = treasury_bank;
  db.data.treasury_d360 = treasury_d360;
  db.data.customTreasuries = customTreasuries;
  db.data.butcheryLedgers = butcheryLedgers;
  if (body.settings && typeof body.settings === 'object') {
    db.data.settings = { ...db.data.settings, ...body.settings };
  }
  savePersistedDbState(db);

  const counts = {
    sales: entries.length,
    purchases: purchases.length,
    treasury_general: treasury_general.length,
    treasury_bank: treasury_bank.length,
    treasury_d360: treasury_d360.length,
    custom: customCount,
    butcheries: butcheryCount,
  };
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const baseName = path.basename(db.dbFile, path.extname(db.dbFile));

  res.json({
    ok: true,
    engine: 'sqlite3',
    fileName: db.data.settings?.masterFileName || baseName,
    dbFile: db.dbFile,
    dbPath: db.dbPath,
    counts,
    total,
    message: `تم الحفظ في ${db.dbFile} (${total} قيد).`,
  });
});

app.post('/api/clear-all', jsonParser, (req, res) => {
  const db = getActiveDb();
  const baseName = path.basename(db.dbFile, path.extname(db.dbFile));
  const backupFile = `${baseName}_before_wipe_${formatStamp()}.db`;
  if (db.rawBytes) {
    db.backups.unshift({ name: backupFile, bytes: Buffer.from(db.rawBytes) });
    if (db.backups.length > 25) db.backups.length = 25;
  }
  db.data.entries = [];
  db.data.purchases = [];
  db.data.treasury_general = [];
  db.data.treasury_bank = [];
  db.data.treasury_d360 = [];
  db.data.customTreasuries = [];
  db.data.butcheryLedgers = {};
  if (db.data.settings && typeof db.data.settings === 'object') {
    db.data.settings.butcheryCogsStore = {};
    db.data.settings.butcheryPnlStore = {};
    db.data.settings.butcheryPosStore = {};
    if (db.data.settings.aiStudioConfig && typeof db.data.settings.aiStudioConfig === 'object') {
      db.data.settings.aiStudioConfig.customFormRecords = {};
    }
  }
  db.rawBytes = null;
  savePersistedDbState(db);

  res.json({
    ok: true,
    backupFile,
    dbFile: db.dbFile,
    message: `تم تفريغ قاعدة البيانات (${db.dbFile}) بنجاح.`,
  });
});

app.post('/api/new-db', jsonParser, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  activeDbFile = sanitizeDbFileName(body.fileName || 'farm_accounts');
  const db = getActiveDb();
  const baseName = path.basename(db.dbFile, path.extname(db.dbFile));
  res.json({
    ok: true,
    fileName: baseName,
    dbFile: db.dbFile,
    dbPath: db.dbPath,
    message: `تم إنشاء وتفعيل قاعدة البيانات: ${db.dbFile}`,
  });
});

app.get('/api/backup-db', (req, res) => {
  const db = getActiveDb();
  const baseName = path.basename(db.dbFile, path.extname(db.dbFile));
  const stamp = formatStamp().slice(0, 13);
  const payload = db.rawBytes && db.rawBytes.length > 16
    ? db.rawBytes
    : Buffer.from(JSON.stringify(db.data, null, 2), 'utf-8');
  const ext = db.rawBytes && db.rawBytes.length > 16 ? 'db' : 'json';
  const contentType = ext === 'db' ? 'application/x-sqlite3' : 'application/json; charset=utf-8';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${baseName}_backup_${stamp}.${ext}"`);
  res.send(payload);
});

// Disk DB Bridge APIs (in-memory compatible with desktop EXE & Browser sql.js)
app.get('/api/disk-db/info', (req, res) => {
  const db = getActiveDb();
  const exists = Boolean(db.rawBytes && db.rawBytes.length > 16);
  res.json({
    ok: true,
    engine: 'exe-disk-bridge',
    dbPath: db.dbPath,
    dbFile: db.dbFile,
    exists,
    size: exists ? db.rawBytes.length : 0,
    oneDriveDir: '',
    oneDriveDbPath: '',
    isOneDrive: false,
  });
});

app.get('/api/disk-db/load', (req, res) => {
  const db = getActiveDb();
  if (!db.rawBytes || db.rawBytes.length <= 16) {
    return res.status(204).end();
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  return res.send(db.rawBytes);
});

app.post('/api/disk-db/save', rawParser, (req, res) => {
  const db = getActiveDb();
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  db.rawBytes = Buffer.from(buf);
  res.json({
    ok: true,
    dbPath: db.dbPath,
    dbFile: db.dbFile,
    size: db.rawBytes.length,
  });
});

app.post('/api/backup-folder', jsonParser, (req, res) => {
  try {
    const db = getActiveDb();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const baseName = sanitizeFolderSegment(
      body.baseName || path.basename(db.dbFile, path.extname(db.dbFile)) || 'farm_accounts',
      'farm_accounts'
    );
    const stamp = formatStamp();
    const folderName = sanitizeFolderSegment(body.folderName || `Backup_${baseName}_${stamp}`, `Backup_${stamp}`);
    const targetDir = path.join(BACKUPS_ROOT_DIR, folderName);
    const resolvedRoot = path.resolve(BACKUPS_ROOT_DIR);
    const resolvedTarget = path.resolve(targetDir);
    if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      return res.status(400).json({ ok: false, error: 'اسم مجلد النسخ الاحتياطي غير صالح.' });
    }

    fs.mkdirSync(resolvedTarget, { recursive: true });

    const createdFiles = [];
    // 1. Write SQLite .db file inside the folder if available (from client base64 or in-memory rawBytes)
    let sqliteBuf = null;
    if (typeof body.sqliteBase64 === 'string' && body.sqliteBase64.length > 16) {
      const decoded = Buffer.from(body.sqliteBase64, 'base64');
      if (decoded.length > 16) {
        sqliteBuf = decoded;
        db.rawBytes = Buffer.from(decoded);
      }
    } else if (db.rawBytes && db.rawBytes.length > 16) {
      sqliteBuf = Buffer.from(db.rawBytes);
    }

    if (sqliteBuf) {
      const dbFileName = sanitizeDbFileName(body.dbFileName || `${baseName}_${stamp}.db`);
      fs.writeFileSync(path.join(resolvedTarget, dbFileName), sqliteBuf);
      createdFiles.push(dbFileName);
    }

    // 2. Write complete JSON database backup inside the folder
    const backupPayload = (body.backupJson && typeof body.backupJson === 'object') ? body.backupJson : db.data;
    const rawJsonName = sanitizeFolderSegment(body.jsonFileName || `${baseName}_${stamp}.json`, `${baseName}.json`);
    const jsonFileName = /\.json$/i.test(rawJsonName) ? rawJsonName : `${rawJsonName}.json`;
    fs.writeFileSync(path.join(resolvedTarget, jsonFileName), JSON.stringify(backupPayload, null, 2), 'utf8');
    createdFiles.push(jsonFileName);

    // 3. Write summary info file inside the folder
    const infoText = String(body.summaryText || '').trim() || [
      `مجلد النسخة الاحتياطية: ${folderName}`,
      `تاريخ الإنشاء: ${new Date().toISOString()}`,
      `الملفات داخل المجلد: ${createdFiles.join(' | ')}`,
    ].join('\n');
    const infoFileName = 'backup_info.txt';
    fs.writeFileSync(path.join(resolvedTarget, infoFileName), '\uFEFF' + infoText, 'utf8');
    createdFiles.push(infoFileName);

    return res.json({
      ok: true,
      folderName,
      folderPath: `.farm_accounts_data/backups/${folderName}`,
      files: createdFiles,
      hasSqliteDb: Boolean(sqliteBuf),
      downloadUrl: `/api/backup-folder/download?folder=${encodeURIComponent(folderName)}`,
      message: `تم إنشاء مجلد النسخة الاحتياطية (${folderName}) وبداخله قاعدة البيانات بنجاح.`,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'تعذر إنشاء مجلد النسخة الاحتياطية.' });
  }
});

app.get('/api/backup-folder/download', (req, res) => {
  try {
    const folderName = sanitizeFolderSegment(req.query.folder || '', '');
    if (!folderName) {
      return res.status(400).json({ ok: false, error: 'اسم المجلد مطلوب.' });
    }
    const resolvedRoot = path.resolve(BACKUPS_ROOT_DIR);
    const resolvedTarget = path.resolve(path.join(BACKUPS_ROOT_DIR, folderName));
    if (!resolvedTarget.startsWith(resolvedRoot + path.sep) || !fs.existsSync(resolvedTarget)) {
      return res.status(404).json({ ok: false, error: 'مجلد النسخة الاحتياطية غير موجود.' });
    }

    const fileNames = fs.readdirSync(resolvedTarget).filter((f) => {
      const full = path.join(resolvedTarget, f);
      return fs.statSync(full).isFile();
    });

    const zipEntries = [{ name: `${folderName}/`, isDir: true }];
    for (const f of fileNames) {
      zipEntries.push({
        name: `${folderName}/${f}`,
        data: fs.readFileSync(path.join(resolvedTarget, f)),
      });
    }
    const zipBuffer = buildZipBuffer(zipEntries);
    const asciiFallback = folderName.replace(/[^\x20-\x7E]/g, '_') || 'FarmAccounts_Backup';
    const encodedUtf8 = encodeURIComponent(`${folderName}.zip`);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}.zip"; filename*=UTF-8''${encodedUtf8}`);
    return res.send(zipBuffer);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'تعذر تجهيز ملف النسخة الاحتياطية.' });
  }
});

app.post('/api/disk-db/backup-now', rawParser, (req, res) => {
  const db = getActiveDb();
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (buf.length > 16) {
    db.rawBytes = Buffer.from(buf);
  }
  const baseName = sanitizeFolderSegment(path.basename(db.dbFile, path.extname(db.dbFile)) || 'farm_accounts', 'farm_accounts');
  const stamp = formatStamp();
  const folderName = `${baseName}_backup_${stamp}`;
  const backupFile = `${baseName}_backup_${stamp}.db`;
  if (db.rawBytes && db.rawBytes.length > 16) {
    db.backups.unshift({ name: backupFile, bytes: Buffer.from(db.rawBytes) });
    if (db.backups.length > 25) db.backups.length = 25;
  }
  try {
    const targetDir = path.join(BACKUPS_ROOT_DIR, folderName);
    fs.mkdirSync(targetDir, { recursive: true });
    if (db.rawBytes && db.rawBytes.length > 16) {
      fs.writeFileSync(path.join(targetDir, backupFile), db.rawBytes);
    }
    fs.writeFileSync(path.join(targetDir, `${baseName}_backup_${stamp}.json`), JSON.stringify(db.data, null, 2), 'utf8');
  } catch {
    // ignore read-only fs errors
  }
  res.json({
    ok: true,
    dbPath: db.dbPath,
    dbFile: db.dbFile,
    folderName,
    backupPath: `.farm_accounts_data/backups/${folderName}/${backupFile}`,
    backupFile,
    downloadUrl: `/api/backup-folder/download?folder=${encodeURIComponent(folderName)}`,
    oneDriveMirror: '',
    message: `تم إنشاء مجلد النسخة الاحتياطية (${folderName}) وحفظ قاعدة البيانات بداخله بنجاح.`,
  });
});

app.post('/api/disk-db/browse', (req, res) => {
  res.json({ ok: true, cancelled: true });
});

app.post('/api/disk-db/set-path', jsonParser, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const reqPath = String(body.dbPath || '').trim();
  if (!reqPath) {
    return res.status(400).json({ ok: false, error: 'يرجى إدخال اسم أو مسار صحيح لملف قاعدة البيانات.' });
  }
  activeDbFile = sanitizeDbFileName(reqPath);
  const db = getActiveDb();
  return res.json({
    ok: true,
    dbPath: db.dbPath,
    dbFile: db.dbFile,
    exists: Boolean(db.rawBytes && db.rawBytes.length > 16),
  });
});

app.post('/api/disk-db/open-folder', (req, res) => {
  res.json({ ok: true });
});

app.post('/api/disk-db/use-onedrive', (req, res) => {
  res.status(404).json({
    ok: false,
    error: 'مجلد OneDrive غير متوفر في بيئة الويب السحابية؛ يتم الحفظ محلياً في المتصفح.',
  });
});

app.get('/api/disk-db/restore-onedrive', (req, res) => {
  res.status(404).json({
    ok: false,
    error: 'الاستعادة من OneDrive غير متوفرة في بيئة الويب السحابية.',
  });
});

// App Source Self-Edit APIs (in-memory)
app.get('/api/app-source', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(getActiveHtmlBuffer());
});

app.post('/api/app-source/save', rawParser, (req, res) => {
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (buf.length < 10000) {
    return res.status(400).json({ ok: false, error: 'حجم الكود غير صالح.' });
  }
  htmlVersionStack.push(getActiveHtmlBuffer());
  if (htmlVersionStack.length > 10) htmlVersionStack.shift();
  customHtmlBuffer = Buffer.from(buf);
  return res.json({
    ok: true,
    message: 'تم تعديل كود التطبيق وحفظ نسخة أمان سابقة بنجاح!',
  });
});

app.post('/api/app-source/rollback', (req, res) => {
  if (htmlVersionStack.length > 0) {
    customHtmlBuffer = htmlVersionStack.pop();
    return res.json({
      ok: true,
      message: 'تم التراجع عن آخر تعديل واستعادة النسخة السابقة بنجاح.',
    });
  }
  customHtmlBuffer = null;
  return res.json({
    ok: true,
    message: 'تمت استعادة النسخة الأصلية المدمجة بنجاح.',
  });
});

// Server-side Gemini AI Assistant (@google/genai, gemini-4-hydrogen with gemini-3.1-flash-lite fallback)
const GEMINI_MODEL = 'gemini-4-hydrogen';
const GEMINI_FALLBACK_MODEL = 'gemini-3.1-flash-lite';
const GEMINI_CHAT_MODELS = [GEMINI_MODEL, GEMINI_FALLBACK_MODEL];

function getGeminiClient() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function safeParseJsonObject(rawText) {
  let s = String(rawText || '').trim();
  s = s.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // try extracting JSON object substring
  }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      const parsed = JSON.parse(s.slice(first, last + 1));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // fall through
    }
  }
  return { action: 'reply_text', text: s || 'تم استلام رد فارغ من Gemini.' };
}

function buildFarmAccountsSystemInstruction(context) {
  const ctx = context && typeof context === 'object' ? context : {};
  const snapshot = JSON.stringify({
    appName: ctx.appTitle || 'نظام المبيعات والخزينة',
    today: ctx.today || new Date().toISOString().slice(0, 10),
    activeModule: ctx.activeModule || 'sales',
    summary: ctx.summary || {},
    topDebtors: Array.isArray(ctx.topDebtors) ? ctx.topDebtors.slice(0, 10) : [],
    customers: Array.isArray(ctx.customers) ? ctx.customers.slice(0, 30) : [],
    suppliers: Array.isArray(ctx.suppliers) ? ctx.suppliers.slice(0, 30) : [],
    recentEntries: Array.isArray(ctx.recentEntries) ? ctx.recentEntries.slice(0, 12) : [],
    customTreasuries: Array.isArray(ctx.customTreasuries) ? ctx.customTreasuries.slice(0, 8) : [],
    blueprint: typeof ctx.blueprint === 'string' ? ctx.blueprint.slice(0, 1400) : '',
  });

  return [
    'You are the intelligent Arabic Accounting & Operations Assistant inside "نظام المبيعات والخزينة" (FarmAccounts).',
    'Always respond in clear, concise, professional Arabic aligned with the app identity (sales, purchases, customer/supplier balances, treasuries, expenses, and birds/farm operations).',
    'Return ONLY a single valid JSON object (no markdown fences, no extra prose outside JSON).',
    'Supported JSON actions (choose the most accurate one):',
    '1) {"action":"reply_text","text":"إجابة عربية دقيقة ومختصرة مع أرقام فعلية من السياق"}',
    '2) {"action":"log_transaction","transactionType":"sale|sale_payment|purchase|purchase_payment|treasury_in|treasury_out","moduleKey":"sales|purchases|treasury_general|treasury_bank|treasury_d360","date":"YYYY-MM-DD","customer":"اسم العميل أو المورد أو الحساب","amount":1000,"description":"البيان التفصيلي","summary":"رسالة تأكيد عربية واضحة"}',
    '3) {"action":"switch_module","target":"sales|purchases|treasury_general|treasury_bank|treasury_d360","summary":"رسالة عربية"}',
    '4) {"action":"filter_customer","customer":"اسم العميل أو المورد","moduleKey":"sales|purchases|","summary":"رسالة عربية"}',
    '5) {"action":"open_summary","summaryType":"customers|suppliers|expenses|birds","summary":"رسالة عربية"}',
    '6) {"action":"show_balances"}',
    '7) {"action":"update_theme","appTitle":"","palette":"default|royal_blue|farm_green|purple_gold|teal_modern|crimson_dark|dark_navy|dark_emerald|dark_gemini|slate_pro","fontScale":"1"}',
    '8) {"action":"create_tab","name":"...","parentName":"","type":"group|sales|purchases|expenses|treasury|ai_summary|custom_form","includeKeywords":[],"excludeKeywords":[],"minAmount":null,"maxAmount":null,"flowType":"all|in|out","formFields":[{"key":"f1","name":"...","type":"text|number|date|select|textarea","options":[]}]}',
    '9) {"action":"add_transfer_button","label":"...","targetKey":"treasury_general|treasury_bank|treasury_d360|sales|purchases"}',
    '10) {"action":"add_ai_rule","keyword":"الكلمة في البيان","category":"اسم التصنيف","summary":"رسالة تأكيد عربية"}',
    '11) {"action":"delete_feature","name":"..."}',
    '12) {"action":"multi","summary":"ملخص عربي","actions":[...]}',
    'Rules:',
    '- When the user asks to log/add/record a sale, purchase, customer payment, supplier payment, or treasury movement, use "log_transaction" with exact amount > 0, date (default to today if unspecified), customer/supplier name, and descriptive Arabic description.',
    '- When the user asks to customize (تخصيص) the app theme, add a custom tab/form/summary, add a transfer button, or add a custom AI classification rule (تخصيص تقسيم AI), return the matching structured action directly.',
    '- When the user asks for financial analysis, top debtors, totals, recommendations, or Q&A about their records, use "reply_text" and compute directly from the LIVE APP DATA below. Never invent transactions not in the data.',
    '- Keep responses concise, accurate, and formatted with clear bullet points when presenting numbers.',
    'LIVE APP DATA:',
    snapshot,
  ].join('\n');
}

function isDailyQuotaExhausted(err) {
  const msg = String(err?.message || err || '');
  return /PerDay|requests per day|limit:\s*0\b/i.test(msg);
}

function shouldFallbackModel(err) {
  const status = Number(err?.status || err?.statusCode) || 0;
  if (status === 429 || status === 404 || status === 503) return true;
  const msg = String(err?.message || err || '');
  return /RESOURCE_EXHAUSTED|NOT_FOUND|UNAVAILABLE|quota/i.test(msg);
}

function isRetryableGeminiError(err) {
  if (isDailyQuotaExhausted(err)) return false;
  const status = Number(err?.status || err?.statusCode) || 0;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  const msg = String(err?.message || '');
  return /ETIMEDOUT|ECONNRESET|ENOTFOUND|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|fetch failed/i.test(msg);
}

async function callGeminiWithRetry(ai, requestParams, maxRetries = 1) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const timeoutMs = 26000;
      const result = await Promise.race([
        ai.models.generateContent(requestParams),
        new Promise((_, reject) =>
          setTimeout(() => {
            const timeoutErr = new Error('انتهت مهلة انتظار رد Gemini مؤقتاً؛ يرجى المحاولة مجدداً.');
            timeoutErr.status = 504;
            reject(timeoutErr);
          }, timeoutMs)
        ),
      ]);
      return result;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isRetryableGeminiError(err)) {
        const delayMs = 800 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function generateWithModelFallback(ai, buildParams, maxRetriesPerModel = 1) {
  let lastErr = null;
  for (let i = 0; i < GEMINI_CHAT_MODELS.length; i++) {
    const model = GEMINI_CHAT_MODELS[i];
    const thinkingLevel = model === GEMINI_FALLBACK_MODEL ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW;
    try {
      const response = await callGeminiWithRetry(ai, buildParams(model, thinkingLevel), maxRetriesPerModel);
      return { response, model };
    } catch (err) {
      lastErr = err;
      const hasNext = i + 1 < GEMINI_CHAT_MODELS.length;
      if (hasNext && shouldFallbackModel(err)) {
        console.warn(`[Gemini Fallback] ${model} failed (${err?.status || 'err'}), falling back to ${GEMINI_CHAT_MODELS[i + 1]}`);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

app.use('/api/gemini', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  return next();
});

app.get('/api/gemini/status', (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const configured = Boolean((process.env.GEMINI_API_KEY || '').trim());
  res.json({
    ok: true,
    configured,
    model: GEMINI_MODEL,
    fallbackModel: GEMINI_FALLBACK_MODEL,
  });
});

app.post('/api/gemini/verify', async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const ai = getGeminiClient();
  if (!ai) {
    return res.status(200).json({
      ok: false,
      configured: false,
      valid: false,
      model: GEMINI_MODEL,
      code: 'API_KEY_MISSING',
      message: 'مفتاح GEMINI_API_KEY غير مضبوط في الخادم حالياً. أضفه من لوحة Settings > Secrets ثم أعد الفحص.',
    });
  }

  const startedAt = Date.now();
  try {
    // Use lightweight models.get metadata request first so verifying the key does NOT burn daily generateContent quota
    const modelInfo = await Promise.race([
      ai.models.get({ model: GEMINI_MODEL }),
      new Promise((_, reject) =>
        setTimeout(() => {
          const timeoutErr = new Error('انتهت مهلة الاتصال بخدمة Gemini.');
          timeoutErr.status = 504;
          reject(timeoutErr);
        }, 12000)
      ),
    ]);
    const latencyMs = Date.now() - startedAt;
    const resolvedModel = String(modelInfo?.name || GEMINI_MODEL).replace(/^models\//, '');
    return res.status(200).json({
      ok: true,
      configured: true,
      valid: true,
      model: resolvedModel,
      latencyMs,
      message: `الاتصال بمساعد Gemini صالح ونشط (${resolvedModel} + احتياطي ${GEMINI_FALLBACK_MODEL} • ${latencyMs}ms).`,
    });
  } catch (err) {
    const upstreamStatus = Number(err?.status || err?.statusCode) || 500;
    const rawMsg = String(err?.message || err || 'Unknown error');
    let friendly = 'تعذر التحقق من اتصال Gemini حالياً.';
    if (upstreamStatus === 400 || upstreamStatus === 401 || upstreamStatus === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(rawMsg)) {
      friendly = 'مفتاح GEMINI_API_KEY غير صالح أو يفتقر للصلاحيات. تحقق منه في Settings > Secrets.';
    } else if (upstreamStatus === 429 || /RESOURCE_EXHAUSTED/i.test(rawMsg)) {
      friendly = 'المفتاح صالح لكن تم بلوغ حصة الاستخدام المجانية (429). يمكنك اختيار مفتاح مفوّتر (Billing-enabled) من Settings > Secrets لرفع الحصة.';
    } else if (upstreamStatus === 404 || /NOT_FOUND/i.test(rawMsg)) {
      friendly = `النموذج (${GEMINI_MODEL}) غير متاح حالياً.`;
    }
    return res.status(200).json({
      ok: false,
      configured: true,
      valid: false,
      model: GEMINI_MODEL,
      upstreamStatus,
      message: friendly,
    });
  }
});

app.post('/api/gemini/chat', jsonParser, async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) {
    return res.status(400).json({ ok: false, error: 'يرجى كتابة سؤالك أو طلبك أولاً.' });
  }
  if (prompt.length > 8000) {
    return res.status(400).json({ ok: false, error: 'النص المدخل طويل جداً؛ يرجى اختصاره والمحاولة مجدداً.' });
  }

  const ai = getGeminiClient();
  if (!ai) {
    // Use HTTP 500 (not 503) so reverse proxies with proxy_intercept_errors on 502/503/504 never replace JSON with HTML
    return res.status(500).json({
      ok: false,
      code: 'API_KEY_MISSING',
      error: 'مفتاح GEMINI_API_KEY غير مضبوط في الخادم حالياً. يرجى إضافته أو تفعيله من لوحة Settings > Secrets ثم إعادة المحاولة.',
    });
  }

  try {
    const history = Array.isArray(body.history) ? body.history.slice(-6) : [];
    const contents = [];
    for (const turn of history) {
      if (!turn || typeof turn !== 'object') continue;
      const role = turn.role === 'model' ? 'model' : 'user';
      const text = String(turn.text || '').trim();
      if (text) {
        contents.push({ role, parts: [{ text: text.slice(0, 1500) }] });
      }
    }
    contents.push({ role: 'user', parts: [{ text: prompt }] });

    const systemInstruction = buildFarmAccountsSystemInstruction(body.context);
    const { response, model: usedModel } = await generateWithModelFallback(
      ai,
      (model, thinkingLevel) => ({
        model,
        contents,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          thinkingConfig: {
            thinkingLevel,
          },
        },
      }),
      1
    );

    const rawText = (response?.text || '').trim();
    if (!rawText) {
      return res.status(500).json({
        ok: false,
        code: 'EMPTY_RESPONSE',
        error: 'لم يُرجع Gemini محتوى نصياً؛ يرجى إعادة صياغة الطلب والمحاولة مرة أخرى.',
      });
    }

    const parsed = safeParseJsonObject(rawText);
    return res.json({
      ok: true,
      model: usedModel,
      action: parsed,
    });
  } catch (err) {
    const upstreamStatus = Number(err?.status || err?.statusCode) || 500;
    const rawMsg = String(err?.message || err || 'Unknown Gemini API error');
    console.error('[Gemini API Error]', upstreamStatus, rawMsg);

    let friendlyError = `تعذر إتمام طلب Gemini: ${rawMsg}`;
    let safeHttpStatus = 500;
    if (upstreamStatus === 400 || upstreamStatus === 401 || upstreamStatus === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(rawMsg)) {
      friendlyError = 'تعذر التحقق من مفتاح Gemini API. يرجى التحقق من المفتاح في لوحة Settings > Secrets.';
      safeHttpStatus = 400;
    } else if (upstreamStatus === 429 || /RESOURCE_EXHAUSTED/i.test(rawMsg)) {
      if (isDailyQuotaExhausted(err)) {
        friendlyError = 'تم استنفاد الحصة اليومية للخطة المجانية في Gemini API لجميع النماذج المتاحة. يمكنك ترقية المفتاح لحساب مفوّتر عبر Settings > Secrets أو الانتظار حتى تجدد الحصة اليومية.';
      } else {
        friendlyError = 'تم تجاوز حد الطلبات المؤقت في الدقيقة لخدمة Gemini API. انتظر دقيقة ثم حاول مجدداً، أو فعّل الفوترة للمفتاح من Settings > Secrets لرفع الحصة.';
      }
      safeHttpStatus = 429;
    } else if (upstreamStatus === 404 || /NOT_FOUND/i.test(rawMsg)) {
      friendlyError = `النموذج المطلوب (${GEMINI_MODEL}) غير متاح حالياً.`;
      safeHttpStatus = 404;
    } else if (upstreamStatus === 504 || /مهلة|DEADLINE_EXCEEDED|ETIMEDOUT/i.test(rawMsg)) {
      friendlyError = 'استغرق الرد وقتاً أطول من المعتاد؛ يرجى إعادة الإرسال بصياغة مختصرة.';
      safeHttpStatus = 500;
    } else if (upstreamStatus >= 400 && upstreamStatus < 500 && upstreamStatus !== 403) {
      safeHttpStatus = upstreamStatus;
    }

    return res.status(safeHttpStatus).json({
      ok: false,
      upstreamStatus,
      error: friendlyError,
      details: rawMsg,
    });
  }
});

app.post('/api/shutdown', (req, res) => {
  // Keep dev server running in cloud web environment
  res.json({ ok: true });
});

app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'Not found' });
});

app.use((err, req, res, _next) => {
  console.error('[Server Error]', err);
  const rawStatus = Number(err?.status || err?.statusCode) || 500;
  const safeStatus = (rawStatus >= 400 && rawStatus < 500 && rawStatus !== 403) ? rawStatus : 500;
  res.status(safeStatus).json({
    ok: false,
    error: err?.message || 'Internal Server Error',
  });
});

app.listen(PORT, HOST, () => {
  console.log(`FarmAccounts server running at http://${HOST}:${PORT}`);
});
