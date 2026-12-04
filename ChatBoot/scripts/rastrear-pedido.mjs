import { readFile, readdir, stat } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const issuerAccounts = [
  { cnpj: '02781113000105', minimum: 6000, variable: 'NATUS_INVOICES_1' },
  { cnpj: '20459052000138', minimum: 2700, variable: 'NATUS_INVOICES_2' },
  { cnpj: '30972851000167', minimum: 1700, variable: 'NATUS_INVOICES_3' },
];
export const verifiedIssuer = (cnpj, nf) => issuerAccounts.some(issuer => issuer.cnpj === cnpj && Number(nf) >= issuer.minimum);
const normalize = value => String(value ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase();
const invoiceLabel = /\b(?:nota\s+fiscal(?:\s+eletronica)?|nf-?e?)\s*[:#.-]?\s*(?:n\s*[º°o.]\s*)?[:#.-]?\s*(\d{4,9})(?!\d|[.,/-]\d)/g;
const invoiceFile = /^(?:nf(?:-?e)?|nota fiscal|boleto)\s*(?:n[º°o.]\s*)?[-:]?\s*(\d{4,9})(?=$|[\s._-])/i;
const invoiceNumber = value => /^\d{4,9}$/.test(String(value ?? '').trim()) ? String(Number(value)) : null;
const dayFormat = new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC' });
const localTimeFormat = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short',
});

export const trackingPrompt = 'Para rastrear seu pedido, envie apenas o número da Nota Fiscal (NF).';

export function trackingInvoice(text) {
  const input = normalize(text);
  if (/^\d{4,9}$/.test(input)) return input;
  const numbers = new Map(Array.from(input.matchAll(invoiceLabel), ([, number]) => [invoiceNumber(number), number]));
  return numbers.size === 1 ? numbers.values().next().value : null;
}

function calendarDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return dayFormat.format(value);
  if (typeof value !== 'string') return null;
  const day = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(value.trim());
  const date = day ? new Date(`${day[3]}-${day[2]}-${day[1]}T00:00:00Z`) :
    iso ? new Date(`${iso[1]}-${iso[2]}-${iso[3]}T00:00:00Z`) : null;
  return date && Number.isFinite(date.getTime()) ? dayFormat.format(date) : null;
}

function eventDate(value) {
  if (typeof value !== 'string' || !calendarDate(value)) return null;
  if (/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    const time = new Date(value);
    return Number.isFinite(time.getTime()) ? localTimeFormat.format(time) : null;
  }
  const time = /T(\d{2}:\d{2})(?::\d{2})?$/.exec(value);
  return time ? `${calendarDate(value)} às ${time[1]}` : calendarDate(value);
}

function place(event) {
  const location = event.localOrigem;
  const city = typeof location?.cidade === 'string' ? location.cidade.trim() : '';
  const uf = typeof location?.uf === 'string' ? location.uf.trim() : '';
  return city && /^[A-Z]{2}$/.test(uf) ? `${city} (${uf})` : null;
}

function eventTime(value) {
  if (typeof value !== 'string') return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T00:00:00-03:00`);
  return Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(value) ? value : value + '-03:00');
}

const stages = ['Recebida para transporte', 'Em transferência', 'Saiu para entrega', 'Entregue'];

function trackingStage(status) {
  const label = normalize(status);
  if (/\b(?:nao entregue|entrega nao|entrega cancelada|entrega pendente|insucesso|tentativa|recusa|recusado|devolucao|devolvida|devolvido)\b/.test(label)) return -1;
  if (/\b(?:realizacao (?:da )?entrega|entrega realizada|entregue|entrega efetuada|entrega finalizada)\b/.test(label)) return 3;
  if (/\b(?:saiu para entrega|saida para entrega|em rota (?:de|para) entrega|em processo de entrega|em entrega|remessa para entrega)\b/.test(label)) return 2;
  if (/\b(?:transferencia|transbordo|em transito|chegada (?:na|em) (?:unidade|filial)|saida (?:da |de )?(?:unidade|filial))\b/.test(label)) return 1;
  if (/\b(?:recebid[ao]|recolhid[ao]|processo de transporte iniciad[ao]|documento de transporte emitido|coleta realizada|coletad[ao]|cte emitido)\b/.test(label)) return 0;
  return -1;
}

const cleanTrackingText = (value, limit) => String(value ?? '').replace(/[\s*_~`]+/g, ' ').trim().slice(0, limit);

export function formatTrackingTimeline(invoice, shipment = {}, tracking = null) {
  const events = (Array.isArray(tracking?.eventosRastreio) ? tracking.eventosRastreio : []).flatMap(event => {
    const date = eventDate(event?.data);
    const time = eventTime(event?.data);
    const status = cleanTrackingText(event?.status, 96);
    if (!date || !Number.isFinite(time) || !status) return [];
    return [{ date, time, status, city: cleanTrackingText(place(event), 48), stage: trackingStage(event.status) }];
  }).sort((a, b) => a.time - b.time);
  const groups = stages.map((_, i) => events.filter(event => event.stage === i));
  const deliveryFromCarrier = eventDate(tracking?.entregueEm);
  const deliveryFromSheet = calendarDate(shipment.delivered);
  const dispatched = calendarDate(shipment.dispatched);
  const destination = cleanTrackingText(place({ localOrigem: tracking?.destinatario }), 48);
  const knownDelivery = Boolean(groups[3].length || deliveryFromCarrier || deliveryFromSheet);
  const lastRecognized = events.findLast(event => event.stage >= 0);
  const current = knownDelivery ? 3 : (lastRecognized?.stage ?? (dispatched ? 0 : -1));
  const carrier = cleanTrackingText(shipment.carrier, 100);
  const carrierEstimate = calendarDate(tracking?.frete?.previsaoEntrega);
  const sheetEstimate = calendarDate(shipment.estimated);
  const headings = [`*NF ${invoice}${carrier ? ` · ${carrier}` : ''}*`];
  if (!knownDelivery && (carrierEstimate || sheetEstimate)) {
    headings.push(`Previsão de entrega: *${carrierEstimate || sheetEstimate}*${carrierEstimate ? '' : ' (planilha da Natu Vale)'}`);
  }

  const important = new Set(groups.flatMap(group => group.slice(-1)));
  const recent = events.filter(event => event.stage >= 0 && !important.has(event)).slice(-(16 - important.size));
  const visibleEvents = new Set([...important, ...recent]);
  const timeline = stages.map((stage, index) => {
    const group = groups[index];
    const reached = group.length > 0 || index === current || (index === 0 && dispatched);
    const fromCarrier = group.length > 0 || (index === 3 && deliveryFromCarrier);
    const marker = index === current ? (fromCarrier ? ' · Etapa atual' : ' · Último registro') : '';
    const title = index === 0 && dispatched && !group.length ? 'Envio registrado' : stage;
    const lines = [reached ? `● *${title}${marker}*` : `○ ${title}${current > index ? ' (sem registro)' : ''}`];
    if (index === 0 && dispatched) lines.push(`   *${dispatched}*`);
    if (index === 3 && !group.length && (deliveryFromCarrier || deliveryFromSheet)) {
      const delivery = deliveryFromCarrier || deliveryFromSheet;
      lines.push(`   *${delivery}${deliveryFromCarrier && destination ? ` · ${destination}` : ''}* · ${deliveryFromCarrier ? 'Confirmada pela transportadora' : 'Registrada na planilha da Natu Vale'}`);
    }
    const visible = group.filter(event => visibleEvents.has(event));
    const hiddenCount = group.length - visible.length;
    if (hiddenCount > 0) lines.push(`   + ${hiddenCount} ${hiddenCount === 1 ? 'registro anterior' : 'registros anteriores'}`);
    for (const event of visible) {
      const city = index === 3 && destination ? destination : event.city;
      lines.push(`   *${event.date}${city ? ` · ${city}` : ''}* · ${event.status}`);
    }
    return lines.join('\n');
  });

  const otherEvents = events.filter(event => event.stage < 0).slice(-2);
  const details = otherEvents.map(event => `   *${event.date}* · ${event.status}${event.city ? ` (${event.city})` : ''}`);
  const parts = [headings.join('\n'), timeline.join('\n\n')];
  if (details.length) parts.push(['*Outros registros da transportadora*', ...details].join('\n'));
  if (events.length || knownDelivery) return parts.join('\n\n');
  return { text: parts.join('\n\n'), needsAgent: true, carrier };
}

export async function buildShipmentIndex(env) {
  const workbookPath = env.NATUS_TRACKING_WORKBOOK?.trim();
  const shipments = await readShipments(workbookPath);
  const issuers = await readIssuers(env);
  const rows = [];
  for (const [nf, matches] of shipments) {
    for (const shipment of matches) {
      if (!shipment.carrier) continue;
      const cnpjs = issuers.get(nf);
      rows.push({ nf, transportadora: shipment.carrier, dispatched: shipment.dispatched,
        estimated: shipment.estimated, delivered: shipment.delivered,
        cnpj: matches.length === 1 && cnpjs?.size === 1 ? [...cnpjs][0] : null });
    }
  }
  const tracking = [...shipments].flatMap(([nf, matches]) => {
    const cnpjs = issuers.get(nf);
    if (matches.length !== 1 || !matches[0].carrier || cnpjs?.size !== 1) return [];
    const { carrier, dispatched, estimated, delivered } = matches[0];
    return [{ nf, cnpj: [...cnpjs][0], transportadora: carrier, dispatched, estimated, delivered }];
  });
  return { rows, tracking };
}

async function readIssuers(env) {
  const issuers = new Map();
  for (const issuer of issuerAccounts) {
    const folder = env[issuer.variable]?.trim();
    if (!folder) throw new Error(`Pasta fiscal não configurada: ${issuer.variable}.`);
    const files = await readdir(folder, { withFileTypes: true });
    for (const file of files) {
      if (!file.isFile() || !/\.pdf$/i.test(file.name)) continue;
      const nf = invoiceNumber(invoiceFile.exec(normalize(file.name))?.[1]);
      if (!nf || Number(nf) < issuer.minimum) continue;
      if (!issuers.has(nf)) issuers.set(nf, new Set());
      issuers.get(nf).add(issuer.cnpj);
    }
  }
  return issuers;
}

async function readShipments(workbookPath) {
  if (!workbookPath) throw new Error('Planilha de envios não configurada.');
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(workbookPath);
  const sheet = workbook.getWorksheet('Envios');
  if (!sheet) throw new Error('A aba Envios está ausente.');
  const columns = new Map();
  sheet.getRow(1).eachCell((cell, col) => columns.set(normalize(cell.text), col));
  if (!columns.has('nota fiscal') || !columns.has('transportadora')) throw new Error('Cabeçalhos de rastreamento ausentes.');
  const shipments = new Map();
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const cell = label => columns.has(label) ? row.getCell(columns.get(label)) : null;
    const number = invoiceNumber(cell('nota fiscal')?.text);
    if (!number) return;
    const carrier = cell('transportadora')?.text.trim();
    const date = label => {
      const value = cell(label)?.value;
      return calendarDate(value?.result ?? value);
    };
    const shipmentsWithNumber = shipments.get(number) ?? [];
    shipmentsWithNumber.push({
      carrier,
      dispatched: date('data de envio'),
      estimated: date('previsao de entrega'),
      delivered: date('data de entrega'),
    });
    shipments.set(number, shipmentsWithNumber);
  });
  return shipments;
}

function formatHostedTracking(invoice, result) {
  if (typeof result.carrier !== 'string' || !result.carrier.trim()) return null;
  const matching = (Array.isArray(result.shipments) ? result.shipments : [])
    .filter(item => invoiceNumber(item?.invoice) === invoice);
  let tracking;
  if (matching.length === 1) {
    const item = matching[0];
    tracking = {
      destinatario: { cidade: item.destination?.city, uf: item.destination?.state },
      entregueEm: item.deliveredAt,
      frete: { previsaoEntrega: item.estimatedDelivery },
      eventosRastreio: (Array.isArray(item.events) ? item.events : []).map(event => ({
        data: event.date, status: event.status, localOrigem: { cidade: event.city, uf: event.state },
      })),
    };
  }
  return formatTrackingTimeline(invoice, result, tracking);
}

export function createTracking(env, request = fetch, getImportedShipment = () => undefined) {
  const workbookPath = env.NATUS_TRACKING_WORKBOOK?.trim();
  const indexPath = env.NATUS_TRACKING_INDEX?.trim() || (env.RENDER === 'true' ? '/etc/secrets/natus-envios.json' : null);
  const hostedEndpoint = 'https://natuvale.com/api/rastreamento.php';
  const jamefHost = env.NATUS_JAMEF_SANDBOX === '1' ? 'https://api-qa.jamef.com.br' : 'https://api.jamef.com.br';
  let workbookCache;
  let accessToken;
  let tokenEndsAt = 0;
  let lastLogin = 0;
  let lastQuery = 0;
  let indexCache;

  async function readIndex() {
    const info = await stat(indexPath);
    const version = `${info.mtimeMs}:${info.size}`;
    if (indexCache?.version !== version) {
      const data = JSON.parse(await readFile(indexPath, 'utf8'));
      if (!Array.isArray(data.tracking)) throw new Error('Índice de rastreamento inválido.');
      const shipments = new Map();
      for (const row of data.tracking) {
        if (shipments.has(row.nf)) throw new Error('NF duplicada no índice de rastreamento.');
        shipments.set(row.nf, row);
      }
      if (Array.isArray(data.rows)) {
        for (const row of data.rows) {
          if (typeof row?.nf === 'string' && /^[1-9]\d{0,8}$/.test(row.nf) && !shipments.has(row.nf)) {
            shipments.set(row.nf, { nf: row.nf, cnpj: null });
          }
        }
      }
      indexCache = { version, shipments };
    }
    return indexCache.shipments;
  }

  async function findIssuer(invoice) {
    const candidates = issuerAccounts.filter(issuer => Number(invoice) >= issuer.minimum);
    const matches = await Promise.all(candidates.map(async issuer => {
      const folder = env[issuer.variable]?.trim();
      if (!folder) throw new Error('Pasta de documentos fiscais não configurada.');
      const files = await readdir(folder, { withFileTypes: true });
      const match = files.some(file => {
        if (!file.isFile() || !/\.pdf$/i.test(file.name)) return false;
        return invoiceNumber(invoiceFile.exec(normalize(file.name))?.[1]) === invoice;
      });
      return match ? issuer.cnpj : null;
    }));
    const issuers = matches.filter(Boolean);
    return issuers.length === 1 ? issuers[0] : null;
  }

  async function jamefToken() {
    if (accessToken && Date.now() < tokenEndsAt) return accessToken;
    if (Date.now() - lastLogin < 60000) return null;
    lastLogin = Date.now();
    const response = await request(`${jamefHost}/auth/v1/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username: env.NATUS_JAMEF_USER, password: env.NATUS_JAMEF_PASSWORD }),
      signal: AbortSignal.timeout(3500), redirect: 'error',
    });
    if (!response.ok) return null;
    const login = (await response.json()).dado?.[0];
    if (typeof login?.accessToken !== 'string' || !login.accessToken) return null;
    accessToken = login.accessToken;
    tokenEndsAt = Date.now() + Math.max(0, (Number(login.expiresIn) || 3600) - 30) * 1000;
    return accessToken;
  }

  async function queryJamef(invoice, issuer) {
    const token = await jamefToken();
    if (!token) return null;
    const waitMs = 2000 - (Date.now() - lastQuery);
    if (waitMs > 0) await wait(waitMs);
    const url = new URL('/consulta/v1/rastreamento', jamefHost);
    url.searchParams.set('documentoRemetente', issuer);
    url.searchParams.set('numeroNotaFiscal', invoice);
    lastQuery = Date.now();
    const response = await request(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(4500), redirect: 'error',
    });
    if (response.status === 401) tokenEndsAt = 0;
    if (!response.ok) return null;
    const data = await response.json();
    const shipments = (Array.isArray(data.dado) ? data.dado : [])
      .flatMap(group => Array.isArray(group?.rastreamento) ? group.rastreamento : [])
      .filter(shipment => invoiceNumber(shipment?.notaFiscal?.numero) === invoice);
    return shipments.length === 1 ? shipments[0] : null;
  }

  return async invoice => {
    const imported = getImportedShipment(invoice);
    if (imported !== undefined || indexPath) {
      // Only a completed lookup can establish that the invoice is missing.
      const match = imported === undefined ? (await readIndex()).get(invoice) : imported;
      if (!match) return null;
      if (!verifiedIssuer(match.cnpj, invoice) || !match.transportadora) return formatTrackingTimeline(invoice);
      const result = { carrier: match.transportadora, dispatched: match.dispatched, estimated: match.estimated, delivered: match.delivered };
      if (/^(jamef|brass?press)$/.test(normalize(result.carrier))) {
        try {
          const response = await request(hostedEndpoint, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(22000),
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cnpj: match.cnpj, nf: invoice }),
          });
          if (response.ok) result.shipments = (await response.json()).shipments;
        } catch {
          // The export can still supply a delivery date if the carrier is unavailable.
        }
      }
      return formatHostedTracking(invoice, result);
    }
    if (!workbookPath) return undefined;
    const info = await stat(workbookPath);
    const version = `${info.mtimeMs}:${info.size}`;
    if (workbookCache?.version !== version) workbookCache = { version, shipments: await readShipments(workbookPath) };
    const shipments = workbookCache.shipments.get(invoice);
    if (!shipments?.length) return null;
    if (shipments.length !== 1 || !shipments[0].carrier) return formatTrackingTimeline(invoice);
    const shipment = shipments[0];
    const issuer = await findIssuer(invoice);
    if (!issuer) return formatTrackingTimeline(invoice);
    if (normalize(shipment.carrier).includes('jamef') && env.NATUS_JAMEF_USER && env.NATUS_JAMEF_PASSWORD) {
      try {
        return formatTrackingTimeline(invoice, shipment, await queryJamef(invoice, issuer));
      } catch {
        // A consulta pode continuar com a data de entrega já registrada no Excel.
      }
    }
    return formatTrackingTimeline(invoice, shipment);
  };
}
