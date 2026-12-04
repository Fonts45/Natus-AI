import { mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verifiedIssuer } from './rastrear-pedido.mjs';

const limit = 50;
const maximumRows = 20000;
const datePattern = /^(\d{2})\/(\d{2})\/(\d{4})$/;
export const expeditionError = (status, message) => Object.assign(new Error(message), { status });

function shipmentDate(value) {
  if (value == null) return null;
  const match = typeof value === 'string' && datePattern.exec(value);
  if (match) {
    const iso = `${match[3]}-${match[2]}-${match[1]}`;
    const date = new Date(iso);
    if (Number.isFinite(date.valueOf()) && date.toISOString().startsWith(iso)) return value;
  }
  throw expeditionError(400, 'O arquivo contém uma data inválida. Gere a exportação novamente.');
}

function normalizeSnapshot(data) {
  const timestamp = typeof data?.updatedAt === 'string' && Date.parse(data.updatedAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > Date.now() + 300000 ||
      !Array.isArray(data.rows) || data.rows.length < 1 || data.rows.length > maximumRows) {
    throw expeditionError(400, 'Use um arquivo de expedição válido, com data e linhas de envio.');
  }
  const occurrences = new Map();
  const rows = data.rows.map(row => {
    const { nf, cnpj, dispatched, estimated, delivered } = row ?? {};
    const carrier = typeof row?.transportadora === 'string' && row.transportadora.trim();
    if (typeof nf !== 'string' || !/^[1-9]\d{0,8}$/.test(nf) || !carrier || carrier.length > 180 ||
        (cnpj != null && !verifiedIssuer(cnpj, nf))) {
      throw expeditionError(400, 'O arquivo contém nota fiscal, transportadora ou emissor inválido.');
    }
    occurrences.set(nf, (occurrences.get(nf) ?? 0) + 1);
    return { nf, carrier, cnpj: cnpj ?? null, dispatched: shipmentDate(dispatched),
      estimated: shipmentDate(estimated), delivered: shipmentDate(delivered) };
  });
  for (const row of rows) if (occurrences.get(row.nf) > 1) row.cnpj = null;
  return { timestamp, rows };
}

export function openExpedition({ directory, hosted = false, demo = false }) {
  if (!directory && !demo) return null;
  if (!demo) {
    if (!hosted) mkdirSync(directory, { recursive: true });
    if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return null;
  }
  const db = new DatabaseSync(demo ? ':memory:' : resolve(directory, 'expedicao.sqlite'));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS expedition_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), source_at INTEGER NOT NULL, imported_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS expedition_sync (
      id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL, failed_at INTEGER NOT NULL, reason TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS expedition_shipments (
      id INTEGER PRIMARY KEY, nf TEXT NOT NULL, carrier TEXT NOT NULL, cnpj TEXT,
      dispatched TEXT, estimated TEXT, delivered TEXT
    );
    CREATE INDEX IF NOT EXISTS expedition_nf ON expedition_shipments (nf);
  `);
  const snapshot = db.prepare('SELECT source_at, imported_at FROM expedition_snapshot WHERE id = 1');
  const byInvoice = db.prepare(`
    SELECT nf, carrier AS transportadora, cnpj, dispatched, estimated, delivered
    FROM expedition_shipments WHERE nf = ? AND cnpj IS NOT NULL
  `);
  const hasInvoice = db.prepare('SELECT 1 FROM expedition_shipments WHERE nf = ? LIMIT 1');
  const invoiceCarriers = db.prepare('SELECT DISTINCT carrier FROM expedition_shipments WHERE nf = ? LIMIT 2');
  const recordSnapshot = db.prepare('INSERT OR REPLACE INTO expedition_snapshot VALUES (1, ?, ?)');
  const recordFailure = db.prepare(`
    INSERT INTO expedition_sync VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET started_at = excluded.started_at, failed_at = excluded.failed_at, reason = excluded.reason
    WHERE excluded.started_at >= expedition_sync.started_at
  `);
  const syncFailure = db.prepare(`
    SELECT failed_at, reason FROM expedition_sync
    WHERE started_at > COALESCE((SELECT imported_at FROM expedition_snapshot WHERE id = 1), 0)
  `);
  const insert = db.prepare('INSERT INTO expedition_shipments (nf, carrier, cnpj, dispatched, estimated, delivered) VALUES (?, ?, ?, ?, ?, ?)');
  const counts = db.prepare(`
    SELECT COUNT(*) AS total, COUNT(delivered) AS delivered, COUNT(cnpj) AS linked
    FROM expedition_shipments
  `);
  const carriers = db.prepare('SELECT DISTINCT carrier FROM expedition_shipments ORDER BY carrier COLLATE NOCASE');
  const where = `WHERE (? = '' OR nf LIKE ?) AND (? = '' OR carrier = ?)
    AND (CASE ? WHEN 'entregue' THEN delivered IS NOT NULL WHEN 'sem-baixa' THEN delivered IS NULL
      WHEN 'sem-emissor' THEN cnpj IS NULL ELSE 1 END)`;
  const countMatches = db.prepare(`SELECT COUNT(*) AS total FROM expedition_shipments ${where}`);
  const search = db.prepare(`SELECT * FROM expedition_shipments ${where}
    ORDER BY substr(dispatched, 7, 4) DESC, substr(dispatched, 4, 2) DESC, substr(dispatched, 1, 2) DESC,
      CAST(nf AS INTEGER) DESC, id LIMIT ? OFFSET ?`);

  return {
    close: () => db.close(),
    shipment(invoice, { includeUnlinked = false } = {}) {
      if (!snapshot.get()) return undefined;
      const match = byInvoice.get(invoice);
      return match ?? (includeUnlinked && hasInvoice.get(invoice) ? { nf: invoice, cnpj: null } : null);
    },
    carrier(invoice) {
      const matches = invoiceCarriers.all(invoice);
      return matches.length === 1 ? matches[0].carrier : null;
    },
    recordFailure(reason, startedAt = Date.now()) {
      recordFailure.run(startedAt, Date.now(), reason);
    },
    importSnapshot(payload) {
      const { timestamp, rows } = normalizeSnapshot(payload);
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = snapshot.get();
        if (previous && timestamp < previous.source_at) {
          throw expeditionError(409, 'O painel já tem uma atualização mais recente.');
        }
        if (previous && timestamp === previous.source_at) {
          recordSnapshot.run(timestamp, Date.now());
          db.exec('COMMIT');
          return counts.get();
        }
        db.exec('DELETE FROM expedition_shipments');
        for (const row of rows) insert.run(row.nf, row.carrier, row.cnpj, row.dispatched, row.estimated, row.delivered);
        recordSnapshot.run(timestamp, Date.now());
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return counts.get();
    },
    list({ query, carrier, status, page }) {
      const args = [query, `${query}%`, carrier, carrier, status];
      const total = countMatches.get(...args).total;
      const pages = Math.max(1, Math.ceil(total / limit));
      const current = Math.min(page, pages);
      return { ...counts.get(), snapshot: snapshot.get() ?? null, syncFailure: syncFailure.get() ?? null,
        carriers: carriers.all().map(row => row.carrier),
        matches: total, pages, page: current, rows: search.all(...args, limit, (current - 1) * limit) };
    },
  };
}
