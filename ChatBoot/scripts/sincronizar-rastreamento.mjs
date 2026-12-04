import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildShipmentIndex } from './rastrear-pedido.mjs';
import { openExpedition } from './expedicao.mjs';

const args = process.argv.slice(2);
const lookup = args.find(arg => /^--nf=\d{4,9}$/.test(arg));
const exportIndex = args.includes('--export');
const expeditionExport = args.includes('--export-expedicao');
const saveLocal = args.includes('--salvar-local');
const sync = args.includes('--sincronizar');
if (args.some(arg => arg !== lookup && !['--export', '--export-expedicao', '--salvar-local', '--sincronizar'].includes(arg))) {
  throw new Error('Use --nf=6065, --export, --export-expedicao, --salvar-local ou --sincronizar.');
}

function deliveryTarget() {
  const host = process.env.NATUS_EXPEDITION_SYNC_URL?.trim();
  const token = process.env.NATUS_EXPEDITION_SYNC_TOKEN?.trim();
  if (!host || !token) throw new Error('Configure o endereço e o token da sincronização.');
  let endpoint;
  try {
    endpoint = new URL('/api/expedicao/sync', host);
  } catch {
    throw new Error('O endereço da sincronização é inválido.');
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('Use um endereço HTTPS sem credenciais na URL.');
  }
  return { endpoint, token };
}

const startedAt = Date.now();
let target;
let failureReason = 'preparo';
try {
  target = sync ? deliveryTarget() : null;
  const updatedAt = new Date().toISOString();
  const index = await buildShipmentIndex(process.env);
  console.log(`Linhas de envio: ${index.rows.length}. NFs com emissor e transportadora confirmados: ${index.tracking.length}.`);
  if (lookup) {
    const nf = String(Number(lookup.split('=')[1]));
    const match = index.tracking.find(row => row.nf === nf);
    console.log(match ? JSON.stringify(match) : `NF ${nf} sem relação única confirmada.`);
    if (!match) process.exitCode = 1;
  }
  if (exportIndex && !process.exitCode) {
    if (!index.tracking.length) throw new Error('Nenhuma nota relacionada. A exportação foi cancelada.');
    const output = new URL('../dados-locais/natus-envios.json', import.meta.url);
    await writeFile(output, JSON.stringify({ updatedAt, tracking: index.tracking }), { mode: 0o600 });
    console.log('Índice privado gerado em dados-locais/natus-envios.json.');
  }
  const snapshot = { updatedAt, rows: index.rows };
  if (saveLocal && !process.exitCode) {
    const directory = process.env.NATUS_EXPEDITION_DIR?.trim() || process.env.NATUS_DATA_DIR?.trim() ||
      fileURLToPath(new URL('../dados-locais/', import.meta.url));
    const store = openExpedition({ directory });
    try {
      const counts = store.importSnapshot(snapshot);
      console.log(`${counts.total} envios salvos no banco local da expedição.`);
    } finally {
      store.close();
    }
  }
  if (expeditionExport && !process.exitCode) {
    await writeFile(new URL('../dados-locais/natus-expedicao.json', import.meta.url), JSON.stringify(snapshot), { mode: 0o600 });
    console.log('Exportação privada gerada em dados-locais/natus-expedicao.json.');
  }
  if (target && !process.exitCode) {
    failureReason = 'envio';
    if (!snapshot.rows.length) throw new Error('A planilha não contém envios válidos. A base atual foi preservada.');
    const response = await fetch(target.endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { Authorization: `Bearer ${target.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshot),
    });
    if (!response.ok) throw new Error(`A sincronização retornou HTTP ${response.status}.`);
    const counts = await response.json();
    console.log(`${counts.total} envios salvos no servidor da expedição.`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
  if (target) {
    try {
      const report = await fetch(new URL('/api/expedicao/sync/failure', target.endpoint), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + target.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: failureReason, startedAt }),
      });
      if (!report.ok) console.error('Não foi possível registrar a falha no painel.');
    } catch {
      console.error('Não foi possível registrar a falha no painel.');
    }
  }
}
