// Local SQLite store (Node 24 built-in). One file: data/desk.db
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { ROOT, DEFAULT_SETTINGS } from './config.mjs';

mkdirSync(path.join(ROOT, 'data'), { recursive: true });
export const db = new DatabaseSync(path.join(ROOT, 'data', 'desk.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, symbol TEXT NOT NULL, action TEXT NOT NULL,
  strength TEXT NOT NULL, setup TEXT NOT NULL, price REAL, data TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new');
CREATE INDEX IF NOT EXISTS signals_ts ON signals(ts);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
  symbol TEXT, message TEXT NOT NULL, data TEXT);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS news (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, symbols TEXT NOT NULL, headline TEXT NOT NULL,
  summary TEXT, source TEXT, url TEXT, tone TEXT, alerted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS news_ts ON news(ts);
CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY, symbol TEXT NOT NULL, qty INTEGER NOT NULL, entry REAL NOT NULL,
  stop REAL NOT NULL, target REAL NOT NULL, opened_at INTEGER NOT NULL,
  closed_at INTEGER, exit REAL, pnl REAL, reason TEXT, signal_id TEXT,
  broker TEXT NOT NULL DEFAULT 'local', status TEXT NOT NULL DEFAULT 'open');
`);

// v2: shorts (side), scalps (kind), simulated fees (fee_rate per side), time stop (max_until)
for (const col of ["side TEXT NOT NULL DEFAULT 'long'", 'kind TEXT', 'fee_rate REAL NOT NULL DEFAULT 0', 'max_until INTEGER']) {
  try { db.exec(`ALTER TABLE trades ADD COLUMN ${col}`); } catch { /* already there */ }
}

/** Direction-aware P&L. Fees: fee_rate is charged on entry and on exit value. */
export const dir = (t) => (t.side === 'short' ? -1 : 1);
export const grossPnl = (t, price) => dir(t) * (price - t.entry) * t.qty;
export const fees = (t, exit) => (t.entry + exit) * t.qty * (t.fee_rate || 0);
export const netPnl = (t, price) => grossPnl(t, price) - fees(t, price);
export const rMultiple = (t, price) => dir(t) * (price - t.entry) / Math.abs(t.entry - t.stop || 1);

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = { ...DEFAULT_SETTINGS };
  for (const r of rows) {
    try { s[r.key] = JSON.parse(r.value); } catch { /* ignore bad row */ }
  }
  return s;
}

export function saveSettings(patch) {
  const allowed = Object.keys(DEFAULT_SETTINGS);
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(patch)) if (allowed.includes(k)) up.run(k, JSON.stringify(v));
  return getSettings();
}

const parse = (row, field = 'data') => (row ? { ...row, [field]: row[field] ? JSON.parse(row[field]) : null } : row);

export function addEvent(kind, message, symbol = null, data = null) {
  const ts = Date.now();
  const r = db.prepare('INSERT INTO events (ts, kind, symbol, message, data) VALUES (?, ?, ?, ?, ?)')
    .run(ts, kind, symbol, message, data ? JSON.stringify(data) : null);
  return { id: Number(r.lastInsertRowid), ts, kind, symbol, message, data };
}
export const recentEvents = (limit = 200) =>
  db.prepare('SELECT * FROM events ORDER BY ts DESC LIMIT ?').all(limit).map((r) => parse(r));

export function saveSignal(sig) {
  db.prepare('INSERT OR REPLACE INTO signals (id, ts, symbol, action, strength, setup, price, data, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sig.id, sig.ts, sig.symbol, sig.action, sig.strength, sig.setup, sig.price, JSON.stringify(sig), sig.status || 'new');
}
export const setSignalStatus = (id, status) => db.prepare('UPDATE signals SET status = ? WHERE id = ?').run(status, id);
export function getSignal(id) {
  const r = db.prepare('SELECT data, status FROM signals WHERE id = ?').get(id);
  return r ? { ...JSON.parse(r.data), status: r.status } : null;
}
export const recentSignals = (limit = 100) =>
  db.prepare('SELECT data, status FROM signals ORDER BY ts DESC LIMIT ?').all(limit)
    .map((r) => ({ ...JSON.parse(r.data), status: r.status }));

export function upsertNews(n) {
  const r = db.prepare('INSERT OR IGNORE INTO news (id, ts, symbols, headline, summary, source, url, tone) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(n.id, n.ts, JSON.stringify(n.symbols), n.headline, n.summary || '', n.source || '', n.url || '', n.tone);
  return r.changes > 0;
}
export const markNewsAlerted = (id) => db.prepare('UPDATE news SET alerted = 1 WHERE id = ?').run(id);
export const recentNews = (limit = 150) =>
  db.prepare('SELECT * FROM news ORDER BY ts DESC LIMIT ?').all(limit).map((r) => ({ ...r, symbols: JSON.parse(r.symbols) }));
export const newsSince = (symbol, sinceTs) =>
  recentNews(400).filter((n) => n.ts >= sinceTs && n.symbols.includes(symbol));

export function openTrade(t) {
  db.prepare('INSERT INTO trades (id, symbol, qty, entry, stop, target, opened_at, signal_id, broker, side, kind, fee_rate, max_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(t.id, t.symbol, t.qty, t.entry, t.stop, t.target, t.opened_at, t.signal_id || null, t.broker, t.side || 'long', t.kind || null, t.fee_rate || 0, t.max_until || null);
}
export function closeTrade(id, exit, reason) {
  const t = db.prepare('SELECT * FROM trades WHERE id = ?').get(id);
  if (!t || t.status !== 'open') return null;
  const pnl = Math.round(netPnl(t, exit) * 100) / 100;
  db.prepare("UPDATE trades SET status = 'closed', closed_at = ?, exit = ?, pnl = ?, reason = ? WHERE id = ?")
    .run(Date.now(), exit, pnl, reason, id);
  return { ...t, status: 'closed', exit, pnl, reason, closed_at: Date.now() };
}
export function setTradeLevels(id, stop, target) {
  db.prepare("UPDATE trades SET stop = ?, target = ? WHERE id = ? AND status = 'open'").run(stop, target, id);
  return db.prepare('SELECT * FROM trades WHERE id = ?').get(id);
}
export const openTrades = () => db.prepare("SELECT * FROM trades WHERE status = 'open' ORDER BY opened_at").all();
export const allTrades = (limit = 500) => db.prepare('SELECT * FROM trades ORDER BY opened_at DESC LIMIT ?').all(limit);
export const tradesClosedSince = (ts) =>
  db.prepare("SELECT * FROM trades WHERE status = 'closed' AND closed_at >= ? ORDER BY closed_at").all(ts);
export const tradesOpenedSince = (ts) => db.prepare('SELECT * FROM trades WHERE opened_at >= ?').all(ts);
