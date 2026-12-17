import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { sameSecret, verifyWebhook } from './scripts/verificar-webhook.mjs';
import { createTracking, formatTrackingTimeline, trackingInvoice, trackingPrompt } from './scripts/rastrear-pedido.mjs';
import { getNumericCnpj, validCnpj } from './scripts/cnpj.mjs';
import { openExpedition } from './scripts/expedicao.mjs';
import { createSchoolUniformFlow, isSchoolBuyerChoice, schoolProfilePrompt, schoolProfileStep } from './scripts/uniforme-escolar.mjs';
import {
  createSchoolIdentity, isSchoolIdentityChoice, schoolIdentityActions, schoolIdentityStep,
} from './scripts/identidade-escolar.mjs';
import { customOrder, customQuantityPrompt, defaultCustomMinimum, isCustomMinimumChoice } from './scripts/uniforme-personalizado.mjs';
import { createOpenAnswer, publicAnswer } from './scripts/respostas-abertas.mjs';

const env = process.env;
const demo = process.argv.includes('--demo');
const render = !demo && env.RENDER === 'true';
const host = render ? '0.0.0.0' : '127.0.0.1';
const port = Number((render ? env.PORT : env.NATUS_PORT) || (render ? 10000 : 8787));
const officialNumber = '+55 24 99261-2870';
const digits = value => String(value ?? '').replace(/\D/g, '');
const phoneId = env.META_PHONE_ID;
const metaHeaders = { Authorization: `Bearer ${env.META_TOKEN}` };
const phoneEndpoint = `https://graph.facebook.com/${env.META_API_VERSION}/${phoneId}`;

if (!demo) {
  if (!/^\d+$/.test(phoneId || '') || !/^v\d+\.\d+$/.test(env.META_API_VERSION || '') ||
      !env.META_TOKEN || !env.META_APP_SECRET || !env.META_VERIFY_TOKEN) {
    throw new Error('Configure as credenciais oficiais da Meta antes de iniciar o WhatsApp.');
  }
  const response = await fetch(`${phoneEndpoint}?fields=display_phone_number`, {
    headers: metaHeaders, signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Não foi possível verificar o número na Meta (HTTP ${response.status}).`);
  const phone = await response.json();
  if (digits(phone.display_phone_number) !== digits(officialNumber)) {
    throw new Error(`O ChatBoot só aceita o número ${officialNumber}.`);
  }
}

const localData = new URL('./dados-locais/', import.meta.url);
const dataDirectory = resolve(env.NATUS_DATA_DIR || fileURLToPath(localData));
const adminConfig = env.NATUS_ADMIN_CONFIG
  ? JSON.parse(env.NATUS_ADMIN_CONFIG)
  : JSON.parse(readFileSync(new URL('natus-admin.local.json', localData), 'utf8'));
if (!demo) mkdirSync(dataDirectory, { recursive: true });
const db = new DatabaseSync(demo ? ':memory:' : resolve(dataDirectory, 'natus.sqlite'));
const settingsDb = demo
  ? new DatabaseSync(fileURLToPath(new URL('natus-demo-settings.sqlite', localData)))
  : db;
settingsDb.exec('CREATE TABLE IF NOT EXISTS automation_settings (id INTEGER PRIMARY KEY, config TEXT NOT NULL)');
db.exec(`
  CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY, status TEXT DEFAULT 'pendente', owner TEXT,
    option INTEGER, activity INTEGER NOT NULL, reminder INTEGER DEFAULT 0, alert INTEGER DEFAULT 0,
    step INTEGER DEFAULT 0, profile_name TEXT, tracking_invoice TEXT
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY, chat TEXT NOT NULL, actor TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS received (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS chat_reads (
    chat TEXT NOT NULL, agent TEXT NOT NULL, last_message INTEGER NOT NULL,
    PRIMARY KEY (chat, agent)
  );
  CREATE TABLE IF NOT EXISTS whatsapp_saved_contacts (
    id TEXT PRIMARY KEY, name TEXT, changed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_chat_id ON messages (chat, id);
`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'internal'").get()) {
  db.exec('ALTER TABLE messages ADD COLUMN internal INTEGER NOT NULL DEFAULT 0');
}
db.exec('CREATE INDEX IF NOT EXISTS messages_latest ON messages (chat, at DESC, id DESC) WHERE internal = 0');
if (!db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name = 'manual_pause'").get()) {
  db.exec("ALTER TABLE chats ADD COLUMN manual_pause INTEGER NOT NULL DEFAULT 0; UPDATE chats SET manual_pause = 1 WHERE status = 'humano'");
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name = 'profile_name'").get()) {
  db.exec('ALTER TABLE chats ADD COLUMN profile_name TEXT');
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name = 'tracking_invoice'").get()) {
  db.exec('ALTER TABLE chats ADD COLUMN tracking_invoice TEXT');
}
const chatColumns = new Set(db.prepare("SELECT name FROM pragma_table_info('chats')").all().map(row => row.name));
for (const [column, type] of Object.entries({
  tracking_carrier: 'TEXT', tracking_cnpj: 'TEXT', tracking_queued_at: 'INTEGER', custom_minimum_offer: 'INTEGER',
  sabbath_notice: 'TEXT', automation_opt_in: 'INTEGER NOT NULL DEFAULT 0',
  operator_at: 'INTEGER NOT NULL DEFAULT 0',
  team_institution: 'TEXT', team_cnpj: 'TEXT', institution_cnpj_attempts: 'INTEGER NOT NULL DEFAULT 0',
})) {
  if (!chatColumns.has(column)) db.exec('ALTER TABLE chats ADD COLUMN ' + column + ' ' + type);
}
const welcomeMenuPrompt = 'Para iniciarmos seu atendimento, selecione uma das opções abaixo:';
const schoolIdentity = createSchoolIdentity(db, { econodataToken: env.NATUS_ECONODATA_TOKEN?.trim() });
if (!chatColumns.has('welcome_menu_sent')) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('ALTER TABLE chats ADD COLUMN welcome_menu_sent INTEGER NOT NULL DEFAULT 0');
    db.prepare(`
      UPDATE chats SET welcome_menu_sent = 1 WHERE EXISTS (
        SELECT 1 FROM messages WHERE chat = chats.id AND actor = 'Natus' AND instr(body, ?) > 0
      )
    `).run(welcomeMenuPrompt);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const admin = Array.isArray(adminConfig) ? adminConfig[0] : adminConfig;
if (typeof admin?.email !== 'string' || !admin.email.trim() ||
    typeof admin.salt !== 'string' || !/^(?:[0-9a-f]{2}){16,64}$/i.test(admin.salt) ||
    typeof admin.hash !== 'string' || !/^[0-9a-f]{64}$/i.test(admin.hash)) {
  throw new Error('Configure a credencial de acesso ao painel.');
}
const panelSalt = Buffer.from(admin.salt, 'hex');
const panelHash = Buffer.from(admin.hash, 'hex');
const sessions = new Map();
const attempts = new Map();
const page = readFileSync(new URL('./painel/index.html', import.meta.url));
const expeditionPage = readFileSync(new URL('./painel/expedicao.html', import.meta.url));
const institutionPages = new Map([
  ['/cnpj-instituicao', ['cnpj-instituicao.html', 'text/html; charset=utf-8']],
  ['/instituicoes', ['instituicoes.html', 'text/html; charset=utf-8']],
  ['/assets/instituicoes.css', ['instituicoes.css', 'text/css; charset=utf-8']],
]);
let expedition;
try {
  expedition = openExpedition({ directory: env.NATUS_EXPEDITION_DIR?.trim() || (!render ? dataDirectory : null), hosted: render, demo });
} catch (error) {
  console.error('Não foi possível abrir o armazenamento da expedição:', error.code ?? error.name);
}
const publicDemo = new URL('./publicar/', import.meta.url);
const brandAssets = [
  ['favicon-natu-vale-circular.svg', 'image/svg+xml'],
  ['logo-natu-vale.png', 'image/png'],
  ['logo-carregamento.svg', 'image/svg+xml'],
  ['natus-navegacao.svg', 'image/svg+xml'],
];
const interfaceFiles = new Map([
  ['/interface/', ['index.html', 'text/html; charset=utf-8']],
  ...[
    ['index.html', 'text/html; charset=utf-8'],
    ['css/styles.css', 'text/css; charset=utf-8'],
    ['css/fonts.css', 'text/css; charset=utf-8'],
    ['assets/imagens/fundo-conversas.png', 'image/png'],
    ...[400, 700, 800].map(weight => [`assets/fontes/montserrat-${weight}.ttf`, 'font/ttf']),
    ...['app', 'views', 'demo-gateway', 'fixtures', 'contact-time'].map(name =>
      [`js/${name}.js`, 'text/javascript; charset=utf-8']),
    ...brandAssets.map(([name, mime]) => [`assets/marca/${name}`, mime]),
  ].map(([file, mime]) => [`/interface/${file}`, [file, mime]]),
  ...brandAssets.map(([name, mime]) => [`/assets/${name}`, [`assets/marca/${name}`, mime]]),
]);
const now = Date.now;
const get = id => db.prepare('SELECT * FROM chats WHERE id = ?').get(id);
const menuRows = [
  { id: '1', title: '👕 Uniforme Escolar', description: 'Educação Adventista' },
  { id: '6', title: '📚 Uniforme da Equipe', description: 'Educação Adventista · Professores e Funcionários' },
  { id: '2', title: '💚 Uniforme Personalizado' },
  { id: '3', title: '🌿 Trabalhe Conosco' },
  { id: '4', title: '🔎 Rastrear Pedido' },
  { id: '5', title: '⭐ Outros Assuntos', description: 'Elogios ou Observações' },
];
const jobSectorStep = 1;
const jobSectors = [
  { id: 'jobs-corte', title: '✂️ Corte' },
  { id: 'jobs-bordado', title: '🪡 Bordado' },
  { id: 'jobs-costura', title: '🧵 Costura' },
  { id: 'jobs-outro', title: 'Nenhuma' },
];
const jobSectorList = { button: 'Escolha um setor', sections: [{ rows: jobSectors }] };
const jobSectorPrompt = 'Em qual área você tem experiência profissional?';
const institutionReviewStep = 5;
const institutionReviewThreshold = 3;
const institutionPrompt = 'Por favor, informe o *nome da instituição* e o *CNPJ* da Rede Adventista.';
const institutionCnpjPattern = /(?<![\p{L}\p{N}])(?:[A-Z0-9]{2}\.[A-Z0-9]{3}\.[A-Z0-9]{3}\/[A-Z0-9]{4}-\d{2}|[A-Z0-9]{12}\d{2}|\d(?:[./-]*\d){5,})(?![\p{L}\p{N}])/iu;
const institutionCnpjRetries = {
  invalido: 'O número informado não é um CNPJ válido. Confira o documento da instituição e tente novamente, por favor.',
  divergente: 'O CNPJ informado não corresponde ao nome da instituição no cadastro. Confira os dados e envie a correção, por favor.',
  'nao-confirmado': 'Ainda não consegui confirmar o vínculo desse CNPJ com a instituição. Confira o número no documento e envie novamente, por favor.',
};
const institutionCnpjSecondTry = {
  invalido: 'O CNPJ tem 14 caracteres. Confira se digitou todos e envie o CNPJ completo da instituição, por favor.',
  unconfirmed: 'Ainda não consegui confirmar o vínculo entre o CNPJ e a instituição. Confira se algum dígito foi digitado incorretamente e envie o CNPJ novamente, por favor.',
};
function institutionFields(body) {
  const candidate = institutionCnpjPattern.exec(body)?.[0] ?? (/^\d[\d./-]*$/.test(body.trim()) ? body.trim() : null);
  const cnpj = validCnpj(candidate);
  const name = body.replace(institutionCnpjPattern, ' ')
    .replace(/^\s*(?:corrigindo|correção|na verdade|o correto é)(?=\s|[:,.-]|$)\s*[:,.-]?\s*/iu, ' ')
    .replace(/\b(?:o\s+)?CNPJ(?:\s+é(?=\s|$))?|\b(?:nome da instituição|instituição|nome)\s*:/giu, ' ')
    .replace(/^[\s*:;,/-]+|[\s*:;,/-]+$/g, '');
  const institution = /\p{L}/u.test(name) && !/^(?:ok|obrigad[oa]|segue)$/i.test(name) ? name.slice(0, 180) : null;
  return { institution, cnpj, invalidCnpj: candidate !== null && !cnpj };
}
const invoiceQuestion = 'Qual seria a *Nota Fiscal* da sua encomenda?';
const trackingQuestion = 'Essa resposta respondeu sua pergunta?';
const trackingVotePattern = /^tracking-(yes|no):(\d{1,9})$/;
const trackingStep = { invoice: 1, feedback: 3, cnpj: 4, escalated: 5 };
const trackingCnpjQuestion = invoice => 'Qual é o *CNPJ* vinculado ao pedido' + (invoice ? ' da *NF ' + invoice + '*' : '') + '?';
const contactCards = {
  1: { name: 'Natu Vale - Uniforme Escolar', number: '5524981419394', intro: 'Estou encaminhando o número responsável por essa área:' },
  2: { name: 'Natu Vale – Produtos Personalizados', number: '5524981019000', intro: 'Estou encaminhando o número do nosso *Gerente de Produção Personalizada*:' },
  3: { name: 'Natu Vale – Departamento Pessoal', number: '5524993956947', intro: 'Envie o seu currículo para esse número:' },
  6: { name: 'Natu Vale – Uniforme da Equipe', number: '5524992823430', intro: 'Estou encaminhando o número responsável por essa área:' },
};
const previousOtherReply = 'Recebi sua mensagem. Vou encaminhá-la à equipe de atendimento. Por favor, aguarde.';
const routes = {
  1: schoolProfilePrompt,
  2: customQuantityPrompt,
  3: 'Entre em contato com o Departamento Pessoal pelo WhatsApp +55 24 99395-6947. Informe a área ou função de interesse, suas habilidades e experiências. Envie seu currículo junto com a mensagem.\nhttps://wa.me/5524993956947',
  4: invoiceQuestion,
  5: 'Irei encaminhar sua mensagem à equipe de atendimento. Comente o que desejar, e logo iremos responde-lo.',
};
const defaultReplies = {
  schoolProfile: schoolProfilePrompt,
  schoolContact: contactCards[1].intro,
  teamContact: contactCards[6].intro,
  customQuantity: customQuantityPrompt,
  customContact: contactCards[2].intro,
  jobsContact: contactCards[3].intro,
  invoice: invoiceQuestion,
  trackingFeedback: trackingQuestion,
  trackingHandoff: 'Recebi o CNPJ e estou encaminhando os dados{pedido} para a equipe. Ela vai verificar e informar a localização atual do pacote. Por favor, aguarde o retorno.',
  other: routes[5],
  closing: 'Estamos a disposição!!',
};
const contactReply = { 1: 'schoolContact', 2: 'customContact', 3: 'jobsContact', 6: 'teamContact' };
const defaultKnowledge = '';
const lookUpShipment = createTracking(env, fetch, invoice => expedition?.shipment(invoice, { includeUnlinked: true }));
const trackingAttempts = new Map();
const schoolUniform = createSchoolUniformFlow({ routesKey: env.NATUS_GOOGLE_ROUTES_API_KEY?.trim() });
const generateAnswer = createOpenAnswer(env, fetch);
const readAutomation = () => {
  const stored = settingsDb.prepare('SELECT config FROM automation_settings WHERE id = 1').get();
  if (!stored) return { manual: routes, replies: defaultReplies, minimum: defaultCustomMinimum, enabled: true, knowledge: defaultKnowledge };
  const automation = JSON.parse(stored.config);
  if (/\bcnpj\b/i.test(automation.manual?.[4] ?? '')) automation.manual[4] = trackingPrompt;
  if (automation.manual?.[5] === previousOtherReply) automation.manual[5] = routes[5];
  if (automation.replies?.other === previousOtherReply) automation.replies.other = defaultReplies.other;
  return {
    ...automation,
    replies: { ...defaultReplies, ...automation.replies },
    minimum: automation.minimum ?? defaultCustomMinimum,
    enabled: automation.replies ? automation.enabled : true,
  };
};

function carrierForTracking(id, invoice) {
  if (!invoice) return null;
  const prefix = '*NF ' + invoice + ' · ';
  const last = db.prepare(`
    SELECT body FROM messages WHERE chat = ? AND actor = 'Natus' AND instr(body, ?) = 1 ORDER BY id DESC LIMIT 1
  `).get(id, prefix);
  return last?.body.slice(prefix.length).split('*', 1)[0] || expedition?.carrier(invoice) || null;
}

function trackingHandoff(id) {
  const chat = id && get(id);
  if (chat?.option !== 4 || chat.step !== trackingStep.escalated || !['pendente', 'humano'].includes(chat.status)) return null;
  let { tracking_cnpj: cnpj, tracking_queued_at: queuedAt, tracking_invoice: invoice } = chat;
  if (!queuedAt) {
    const confirmation = db.prepare(`
      SELECT id, at FROM messages WHERE chat = ? AND actor = 'Natus' AND body LIKE 'Recebi o CNPJ e estou encaminhando%' ORDER BY id DESC LIMIT 1
    `).get(id);
    const message = confirmation && db.prepare(`
      SELECT body FROM messages WHERE chat = ? AND actor = 'Cliente' AND id < ? ORDER BY id DESC LIMIT 1
    `).get(id, confirmation.id);
    cnpj = message && getNumericCnpj(message.body);
    queuedAt = confirmation?.at ?? null;
  }
  return { invoice, cnpj: cnpj ?? null, queuedAt, carrier: chat.tracking_carrier ?? carrierForTracking(id, invoice) };
}

function record(id, actor, body, at = now()) {
  db.prepare('INSERT INTO messages (chat, actor, body, at) VALUES (?, ?, ?, ?)').run(id, actor, body, at);
}

const sabbathMessage = 'A Natu Vale é uma empresa adventista. Nosso atendimento está em pausa para a guarda do sábado, um período de adoração e descanso. Voltamos no *sábado às 18h*, no horário de Brasília. Agradecemos a compreensão!';
const sabbathClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Sao_Paulo', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

function sabbathAt(at) {
  const { weekday, hour, year, month, day } = Object.fromEntries(sabbathClock.formatToParts(at).map(part => [part.type, part.value]));
  if (weekday === 'Fri' && Number(hour) >= 17) return year + '-' + month + '-' + day;
  if (weekday === 'Sat' && Number(hour) < 18) {
    // Use Friday's local date for both sides of midnight.
    return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) - 1)).toISOString().slice(0, 10);
  }
  return null;
}

async function send(id, body, actor = 'Natus', buttons = false, contact = null, list = false, sabbathNotice = null) {
  if (!demo && actor === 'Natus' && sabbathAt(now()) !== sabbathNotice) return false;
  // Reserve the menu before sending, since a timeout can occur after WhatsApp accepts it.
  if (list === true && !db.prepare('UPDATE chats SET welcome_menu_sent = 1 WHERE id = ? AND welcome_menu_sent = 0').run(id).changes) return true;
  if (!demo) {
    const payload = contact
      ? { type: 'contacts', contacts: [{
          name: { formatted_name: contact.name, first_name: contact.name },
          phones: [{ phone: `+${contact.number}`, wa_id: contact.number, type: 'WORK' }],
        }] }
      : list
        ? { type: 'interactive', interactive: { type: 'list', body: { text: body }, action: list === true ? {
            button: 'Escolha uma opção', sections: [{ rows: menuRows }],
          } : list } }
      : buttons
      ? { type: 'interactive', interactive: { type: 'button', body: { text: body }, action: {
          buttons: (buttons === true ? ['Sim', 'Não'].map(title => ({ id: title, title })) : buttons)
            .map(reply => ({ type: 'reply', reply })),
        } } }
      : { type: 'text', text: { body } };
    const response = await fetch(`${phoneEndpoint}/messages`, {
      method: 'POST', headers: { ...metaHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: id, ...payload }), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`WhatsApp recusou a mensagem (HTTP ${response.status}).`);
  }
  record(id, actor, body);
  return true;
}

const institutionStepActive = chat => chat?.option === 1 && chat.step === schoolIdentityStep &&
  chat.status === 'natus' && !chat.manual_pause;
const isInstitutionOption = option => option === 1 || option === 6;
const schoolText = text => text.replaceAll('*', '');

function serveInstitutionPage(res, pathname) {
  const [file, mime] = institutionPages.get(pathname);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  return res.writeHead(200, { 'Content-Type': mime }).end(readFileSync(new URL('./painel/' + file, import.meta.url)));
}

function advanceInstitution(id, action) {
  const request = schoolIdentity.request(id);
  if (action === schoolIdentityActions.retry.id || action === schoolIdentityActions.verify.id) {
    return { message: institutionPrompt };
  }
  if (action === schoolIdentityActions.menu.id) {
    schoolIdentity.close(id);
    db.prepare('UPDATE chats SET option = NULL, step = 0, team_institution = NULL, team_cnpj = NULL, institution_cnpj_attempts = 0 WHERE id = ?').run(id);
    return { message: 'Use o cartão de opções já enviado na conversa.', menu: true };
  }
  if (action === schoolIdentityActions.continue.id && request?.outcome === 'aprovado' && schoolIdentity.approved(request.cnpj)) {
    schoolIdentity.close(id);
    db.prepare("UPDATE chats SET status = 'resolvido', step = 0 WHERE id = ?").run(id);
    return { message: 'Continue com o setor de uniformes escolares. A equipe validará a representação institucional antes de compartilhar informações restritas.', contact: true };
  }
  return null;
}

async function sendSabbathNotice(id) {
  const sabbath = sabbathAt(now());
  if (!sabbath || get(id)?.sabbath_notice === sabbath) return;
  if (await send(id, sabbathMessage, 'Natus', false, null, false, sabbath)) {
    db.prepare('UPDATE chats SET sabbath_notice = ? WHERE id = ?').run(sabbath, id);
  }
}

const resumeCommand = body => /^natus$/i.test(body.trim());
const resumeChatbot = (id, operatorAt = null) => db.prepare(`
  UPDATE chats SET status = 'natus', manual_pause = 0, option = NULL, owner = NULL, reminder = 0, alert = 0, step = 0,
    automation_opt_in = CASE WHEN ? IS NULL THEN automation_opt_in ELSE 1 END, operator_at = COALESCE(?, operator_at),
    tracking_invoice = NULL, tracking_carrier = NULL, tracking_cnpj = NULL, tracking_queued_at = NULL, custom_minimum_offer = NULL,
    team_institution = NULL, team_cnpj = NULL, institution_cnpj_attempts = 0 WHERE id = ?
`).run(operatorAt, operatorAt, id);
const isNatuContact = name => /(?:^|[^\p{L}\p{N}])natu(?:vale)?(?=$|[^\p{L}\p{N}])/iu.test(name || '');

function protectContact(id) {
  db.prepare(`
    UPDATE chats SET manual_pause = 1,
      status = CASE WHEN status = 'resolvido' THEN status ELSE 'humano' END,
      owner = CASE WHEN status = 'resolvido' THEN owner ELSE COALESCE(owner, 'WhatsApp Business') END
    WHERE id = ? AND automation_opt_in = 0 AND manual_pause = 0
  `).run(id);
}
const openingGreeting = /^(?:(?:oi|oie|ola|opa|e ai|bom dia|boa tarde|boa noite|tudo bem|tudo bom|como vai|como esta|como voce esta)(?: |$))+/;
const saoPauloHour = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' });

function greetingForTime(at) {
  const hour = Number(saoPauloHour.format(at));
  if (hour >= 5 && hour < 12) return 'Bom dia';
  if (hour >= 12 && hour < 18) return 'Boa tarde';
  return 'Boa noite';
}

async function incoming(id, body, manual = false, profileName = null, at = now(), replyAllowed = true, selection = null, location = null) {
  let previous = get(id);
  const firstContact = !manual && !db.prepare("SELECT 1 FROM messages WHERE chat = ? AND actor = 'Cliente' LIMIT 1").get(id);
  db.prepare(`
    INSERT INTO chats (id, activity, profile_name) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET activity = MAX(chats.activity, excluded.activity),
      profile_name = CASE WHEN ? THEN COALESCE(excluded.profile_name, chats.profile_name)
        ELSE COALESCE(chats.profile_name, excluded.profile_name) END
  `).run(id, replyAllowed ? now() : at, profileName, Number(replyAllowed));
  record(id, manual ? 'WhatsApp Business' : 'Cliente', body, at);
  if (manual) {
    if (at < (previous?.operator_at ?? 0)) return;
    if (resumeCommand(body)) {
      if (demo || now() - at <= 120000) resumeChatbot(id, at);
    } else {
      db.prepare(`
        UPDATE chats SET status = 'humano', manual_pause = 1, automation_opt_in = 0,
          operator_at = ?, owner = COALESCE(owner, 'WhatsApp Business') WHERE id = ?
      `).run(at, id);
    }
    return;
  }
  const savedContact = db.prepare('SELECT name FROM whatsapp_saved_contacts WHERE id = ? AND name IS NOT NULL').get(id);
  if (!previous?.automation_opt_in && (savedContact || isNatuContact(profileName) || isNatuContact(previous?.profile_name))) {
    protectContact(id);
    return;
  }
  if (!replyAllowed || resumeCommand(body)) return;
  if (previous?.manual_pause || previous?.status === 'humano' || at < (previous?.operator_at ?? 0)) return;
  const awaitingInstitutionReview = previous?.status === 'pendente' && isInstitutionOption(previous.option) && previous.step === institutionReviewStep;
  const queuedForTeam = previous?.status === 'pendente' &&
    (previous.option === 5 || (previous.option === 4 && previous.step === trackingStep.escalated) || awaitingInstitutionReview);
  const correction = awaitingInstitutionReview && !selection ? institutionFields(body) : null;
  const correctedInstitution = correction?.institution ?? (correction && previous.team_institution);
  if (queuedForTeam && now() - at > 120000) return;
  if (queuedForTeam && !selection && (!correctedInstitution || !correction?.cnpj || (!demo && (sabbathAt(now()) || sabbathAt(at))))) return;
  const approvedCorrection = correctedInstitution && correction?.cnpj &&
    await schoolIdentity.checkInstitution(correctedInstitution, correction.cnpj) === 'confirmado';
  if (queuedForTeam && !selection && !approvedCorrection) return;
  if (!demo) {
    if (now() - at > 120000) return;
    if (sabbathAt(now())) return sendSabbathNotice(id);
    if (sabbathAt(at)) return;
  }
  if (queuedForTeam && selection) {
    resumeChatbot(id);
    previous = get(id);
  }

  const choice = body.trim().toLowerCase();
  const normalized = choice.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const greeting = openingGreeting.exec(normalized)?.[0] || '';
  const salutation = greeting ? greetingForTime(at) : '';
  const greet = message => salutation ? `${salutation}!\n\n${message}` : message;
  const request = normalized.slice(greeting.length);
  const requestedChoice = greeting ? request : choice;
  const automation = readAutomation();
  const { replies, minimum } = automation;

  let replied = false;
  const respond = async (message, welcome = true, contact = null, list = false, buttons = false, followUp = null) => {
    if (replied || (!demo && now() - at > 120000)) return;
    replied = true;
    if (!demo && sabbathAt(now())) return sendSabbathNotice(id);
    let reply = message;
    if (contact) {
      if (!await send(id, contact.intro)) return sendSabbathNotice(id);
    }
    else if (!list) {
      if (salutation) reply = greet(message);
      else if (firstContact && welcome) reply = `Olá! ${message}`;
    }
    if (!await send(id, reply, 'Natus', buttons, contact, list)) return sendSabbathNotice(id);
    if (followUp && !await send(id, followUp.text, 'Natus', followUp.buttons)) return sendSabbathNotice(id);
    return true;
  };
  const sendContact = (option, { intro } = {}) => {
    const card = contactCards[option];
    const message = [intro, replies[contactReply[option]]].filter(Boolean).join('\n\n');
    return respond(card.name + ' · +' + card.number, false, { ...card, intro: message });
  };
  const completeInstitution = async option => {
    if (!await sendContact(option)) return;
    schoolIdentity.close(id);
    db.prepare(`
      UPDATE chats SET status = 'resolvido', alert = 0, step = 0, team_institution = NULL, team_cnpj = NULL,
        institution_cnpj_attempts = 0 WHERE id = ?
    `).run(id);
  };
  if (approvedCorrection) return completeInstitution(previous.option);
  const askInstitution = async option => {
    schoolIdentity.close(id);
    db.prepare(`
      UPDATE chats SET option = ?, status = 'natus', owner = NULL, reminder = 0, alert = 0, step = ?,
        team_institution = NULL, team_cnpj = NULL, institution_cnpj_attempts = 0 WHERE id = ?
    `).run(option, schoolIdentityStep, id);
    await respond(institutionPrompt, false);
  };
  const showMenu = () => {
    if (previous?.welcome_menu_sent) return;
    const name = (savedContact?.name || profileName || previous?.profile_name || '').replace(/[*_~\x60]/g, '').trim();
    const address = salutation || 'Olá';
    const welcome = name ? `${address}, *${name}*!` : `${address}!`;
    return respond(`${welcome}\n\n${welcomeMenuPrompt}`, false, null, true);
  };
  const wantsMenu = /^(?:menu|(?:quero )?voltar (?:ao|pro|para o) menu)$/.test(request);
  const wantsAgent = /\b(?:outros assuntos|atendente|atendimento humano|falar com (?:uma pessoa|alguem))\b/.test(request);
  const awaitingJobSector = previous?.option === 3 && previous.step === jobSectorStep && previous.status === 'natus';
  if (selection === 'job-sector' && !awaitingJobSector) return;
  const jobSectorChoice = selection ? body : 'jobs-' + (request === 'nenhuma' ? 'outro' : request);
  const jobSector = awaitingJobSector && jobSectors.find(({ id }) => id === jobSectorChoice);
  if (jobSector) {
    const card = contactCards[3];
    if (!await send(id, replies.jobsContact)) return sendSabbathNotice(id);
    if (!await send(id, card.name + ' · +' + card.number, 'Natus', false, card)) return sendSabbathNotice(id);
    db.prepare("UPDATE chats SET status = 'resolvido', step = 0 WHERE id = ?").run(id);
    return;
  }
  if (body === 'school-institution') {
    if (selection !== 'school' || previous?.option !== 1 || previous.step !== schoolProfileStep || previous.status !== 'natus') return;
    return askInstitution(1);
  }
  if (selection === 'school-cnpj' || (wantsMenu && institutionStepActive(previous))) {
    if (!institutionStepActive(previous)) return;
    const result = advanceInstitution(id, wantsMenu ? schoolIdentityActions.menu.id : body);
    if (result?.menu && !previous.welcome_menu_sent) await showMenu();
    else if (result?.contact) await sendContact(1, { intro: result.message });
    else if (result) await respond(result.message, false);
    return;
  }

  const collectingInstitution = previous && isInstitutionOption(previous.option) && previous.step === schoolIdentityStep && previous.status === 'natus';
  if (collectingInstitution && !selection && !wantsMenu && !wantsAgent) {
    schoolIdentity.close(id);
    const fields = institutionFields(body);
    const cnpj = fields.cnpj ?? previous.team_cnpj;
    const canUpdateInstitution = fields.cnpj || fields.invalidCnpj || !previous.institution_cnpj_attempts || !previous.team_institution;
    const institution = (request && canUpdateInstitution ? fields.institution : null) ?? previous.team_institution;
    const match = fields.invalidCnpj ? 'invalido' : institution && cnpj ? await schoolIdentity.checkInstitution(institution, cnpj) : null;
    if (!match) {
      db.prepare('UPDATE chats SET team_institution = ?, team_cnpj = ? WHERE id = ?').run(institution, cnpj, id);
      const prompt = institution ? 'Qual é o *CNPJ* da instituição da Rede Adventista?' :
        cnpj ? 'Qual é o *nome da instituição* da Rede Adventista?' : institutionPrompt;
      await respond(prompt, false);
      return;
    }
    if (match === 'confirmado') return completeInstitution(previous.option);
    if (match === 'indisponivel') {
      db.prepare('UPDATE chats SET team_institution = ?, team_cnpj = NULL WHERE id = ?').run(institution, id);
      await respond('A consulta ao cadastro está temporariamente indisponível. Por favor, reenvie o CNPJ da instituição em alguns instantes.', false);
      return;
    }
    const attempts = previous.institution_cnpj_attempts + 1;
    if (attempts >= institutionReviewThreshold) {
      db.prepare(`
        UPDATE chats SET status = 'pendente', owner = NULL, alert = 1, step = ?,
          team_institution = ?, team_cnpj = NULL, institution_cnpj_attempts = ? WHERE id = ?
      `).run(institutionReviewStep, institution, attempts, id);
      await respond('Ainda não consegui confirmar o CNPJ da instituição. Vou encaminhar os dados à nossa equipe para conferência. Por favor, aguarde o retorno.', false);
      return;
    }
    db.prepare('UPDATE chats SET team_institution = ?, team_cnpj = NULL, institution_cnpj_attempts = ? WHERE id = ?')
      .run(institution, attempts, id);
    const retry = attempts === 1 ? institutionCnpjRetries[match] : institutionCnpjSecondTry[match === 'invalido' ? 'invalido' : 'unconfirmed'];
    await respond(retry, false);
    return;
  }
  if (collectingInstitution) {
    schoolIdentity.close(id);
    db.prepare('UPDATE chats SET team_institution = NULL, team_cnpj = NULL, institution_cnpj_attempts = 0 WHERE id = ?').run(id);
  }

  const closing = /^(?:(?:nao|oi|ola|bom dia|boa tarde|boa noite|ok|certo|beleza|entendi|perfeito|ta bom|tudo certo) )*(?:(?:muito )?obrigad[oa]|valeu|agradeco|gratidao)(?: (?:mesmo|pela ajuda|pelo atendimento|pelo retorno|pelas informacoes|por tudo|bom dia|boa tarde|boa noite))*$/;
  if (closing.test(normalized)) {
    await respond(replies.closing, false);
    db.prepare("UPDATE chats SET status = 'resolvido', option = NULL, owner = NULL, reminder = 0, alert = 0, step = 0 WHERE id = ?").run(id);
    return;
  }
  const asksForHelp = /^(?:preciso (?:de )?ajuda|pode(?:m)? me ajudar|tenho (?:uma )?duvida|(?:quero|gostaria de) (?:saber mais|(?:ter )?(?:mais )?informacoes))(?: por favor)?$/;
  const needsOptions = !request || asksForHelp.test(request);
  const inTracking = previous?.option === 4 && ['pendente', 'natus'].includes(previous.status);
  const awaitingTrackingCnpj = inTracking && previous.step === trackingStep.cnpj;
  const trackingVote = selection === 'tracking-feedback' ? trackingVotePattern.exec(body) : null;
  const typedTrackingVote = inTracking && previous.step === trackingStep.feedback && !selection
    ? /^(sim|nao)$/.exec(request)?.[1]
    : null;
  if (trackingVote || typedTrackingVote) {
    const invoice = trackingVote?.[2] ?? previous.tracking_invoice;
    if (trackingVote?.[1] === 'yes' || typedTrackingVote === 'sim') {
      db.prepare("UPDATE chats SET status = 'resolvido', option = 4, step = 0, owner = NULL, reminder = 0, alert = 0, tracking_invoice = NULL WHERE id = ?").run(id);
      await respond(replies.closing, false);
    } else {
      const carrier = invoice === previous?.tracking_invoice ? previous.tracking_carrier : null;
      db.prepare(`
        UPDATE chats SET status = 'natus', option = 4, step = ?, owner = NULL, reminder = 0, alert = 0,
          tracking_invoice = ?, tracking_carrier = ?, tracking_cnpj = NULL, tracking_queued_at = NULL WHERE id = ?
      `).run(trackingStep.cnpj, invoice, carrier || carrierForTracking(id, invoice), id);
      await respond(trackingCnpjQuestion(invoice), false);
    }
    return;
  }
  const trackingCnpj = awaitingTrackingCnpj && !selection && getNumericCnpj(body);
  if (trackingCnpj) {
    db.prepare("UPDATE chats SET status = 'pendente', alert = 1, step = ?, tracking_cnpj = ?, tracking_queued_at = ? WHERE id = ?")
      .run(trackingStep.escalated, trackingCnpj, now(), id);
    const order = previous.tracking_invoice ? ' da *NF ' + previous.tracking_invoice + '*' : '';
    await respond(replies.trackingHandoff.replaceAll('{pedido}', order), false);
    return;
  }
  const customizationStep = previous?.option === 2 && previous.status === 'natus' ? previous.step : 0;
  const menuChoice = selection === 'menu' || (!customizationStep && !awaitingTrackingCnpj) ? requestedChoice : '';
  if (menuChoice === '5' || wantsAgent) {
    db.prepare("UPDATE chats SET option = 5, status = 'pendente', owner = NULL, reminder = 0, alert = 1, step = 0 WHERE id = ?").run(id);
    await respond(replies.other, false);
    return;
  }
  const schoolStep = previous?.option === 1 && previous.status === 'natus' ? previous.step : 0;
  const mentionsInvoice = /\b(?:nf|nota fiscal)\b/.test(request);
  const suppliedInvoice = trackingInvoice(body) || (greeting ? trackingInvoice(request) : null);
  if (suppliedInvoice && (mentionsInvoice || (!schoolStep && !customizationStep && !awaitingTrackingCnpj))) {
    const invoice = String(Number(suppliedInvoice));
    if (!inTracking) {
      db.prepare("UPDATE chats SET option = 4, status = 'pendente', owner = NULL, reminder = 0, alert = 0, step = ?, tracking_invoice = NULL WHERE id = ?")
        .run(trackingStep.invoice, id);
    }
    let result;
    try {
      if (demo) {
        result = null;
        if (invoice === '6000') {
          result = formatTrackingTimeline(invoice, { carrier: 'Transportadora de demonstração' }, {
            frete: { previsaoEntrega: '2026-12-03' },
            eventosRastreio: [{ data: '2026-12-02T10:30:00', status: 'Em transferência' }],
          });
        }
      } else {
        const recent = trackingAttempts.get(id);
        const attempt = recent?.until > now() ? recent : { count: 0, until: now() + 60 * 60 * 1000 };
        if (attempt.count < 5) {
          attempt.count++;
          trackingAttempts.set(id, attempt);
          result = await lookUpShipment(invoice);
        }
      }
    } catch (error) {
      console.error(`Falha na leitura de rastreamento${error.code ? ` (${error.code})` : ''}.`);
    }
    if (!demo && now() - at > 120000) return;
    if (result === null) {
      db.prepare(`
        UPDATE chats SET status = 'pendente', owner = NULL, reminder = 0, alert = 1, step = ?, tracking_invoice = ?,
          tracking_carrier = NULL, tracking_cnpj = NULL, tracking_queued_at = ? WHERE id = ?
      `).run(trackingStep.escalated, invoice, now(), id);
      await respond('A nota fiscal *' + suppliedInvoice + '* não foi localizada na nossa base de rastreamento. Aguarde um momento para que nossa equipe de atendimento entre em contato.', false);
      return;
    }
    if (result === undefined) {
      db.prepare("UPDATE chats SET status = 'natus', step = ?, alert = 0, tracking_invoice = NULL WHERE id = ?")
        .run(trackingStep.invoice, id);
      await respond('Não foi possível consultar o rastreamento neste momento. Por favor, tente novamente mais tarde.', false);
      return;
    }
    const followUp = result.needsAgent ? {
      text: replies.trackingFeedback,
      buttons: [['yes', 'Sim'], ['no', 'Não']].map(([vote, title]) => ({ id: 'tracking-' + vote + ':' + invoice, title })),
    } : null;
    db.prepare(`
      UPDATE chats SET status = ?, step = ?, alert = 0, tracking_invoice = ?, tracking_carrier = ?,
        tracking_cnpj = NULL, tracking_queued_at = NULL WHERE id = ?
    `).run(followUp ? 'natus' : 'pendente', followUp ? trackingStep.feedback : trackingStep.invoice,
      followUp ? invoice : null, followUp ? result.carrier || expedition?.carrier(invoice) || null : null, id);
    await respond(result.text || result, true, null, false, false, followUp);
    return;
  }
  const typedShortNumber = /^\d+$/.test(requestedChoice) && !/^[1-6]$/.test(requestedChoice);
  if (inTracking && !awaitingTrackingCnpj && (mentionsInvoice || typedShortNumber)) {
    if (previous.step !== 2) await respond(replies.invoice, false);
    return;
  }
  const confirmedAnswer = !selection && !schoolStep && !customizationStep && !awaitingTrackingCnpj && publicAnswer(request);
  if (confirmedAnswer) {
    await respond(confirmedAnswer);
    return;
  }
  const schoolItems = /\b(?:uniformes?|roupas?|camis(?:a|eta)s?) (?:(?:da |de |do )?(?:escola(?:r|res)?|colegio)|(?:de )?alunos?)\b/;
  const adventist = /\badventist[ao]s?\b/;
  const customItems = /\b(?:(?:personaliz|customiz)\w*|(?:produtos?|uniformes?|roupas?) (?:extras?|diferentes|sob medida|corporativ[oa]s?|profissiona(?:l|is)|(?:para|da|de) (?:a |uma |minha |nossa )?empresa)|outros? produtos?|brindes?)\b/;
  const outsideAdventist = /\b(?:fora (?:da|de) |nao (?:(?:e|sao|seja|sejam) (?:uniformes? )?)?)(?:(?:da|de) )?(?:rede |educacao )?adventist[ao]s?\b/;
  const requestedRoute = [
    [4, /\b(rastre\w*|acompanhar (meu |o )?pedido|status (do |de |do meu )?pedido|cade (o |meu )?pedido|meu pedido (chega|foi enviado))\b/],
    [3, /\b(curriculo|vaga[s]?|emprego|trabalhar (com voces|na natu vale)|trabalhe conosco)\b/],
    [2, outsideAdventist],
    [6, /\b(?:uniformes? da equipe\b|(?=.*\badventist[ao]s?\b)(?=.*\b(?:equipe|professores|funcionarios)\b))/],
    [1, schoolItems],
    [2, customItems],
    [1, adventist],
    [1, /\buniformes?\b/],
    [2, /\b(roupas?|camis(?:a|eta)s?|polos?|jalecos?|moletons?|producao|confeccao|fabricacao)\b/],
  ].find(([, pattern]) => pattern.test(normalized))?.[0];
  const option = /^[1-46]$/.test(menuChoice) ? Number(menuChoice) : requestedRoute ?? null;
  if (awaitingTrackingCnpj && !selection && !wantsMenu && option === null) {
    await respond(/\d/.test(body) ? 'Esse CNPJ parece inválido. Pode conferir e enviar novamente?' : trackingCnpjQuestion(previous.tracking_invoice), false);
    return;
  }
  const schoolSelection = selection === 'school';
  const stayingInSchool = schoolStep && !wantsMenu && !selection &&
    (option === null || (option === 2 && menuChoice !== '2' && !customItems.test(request) && !outsideAdventist.test(request)));
  const minimumChoice = selection === 'custom-minimum';
  const stayingInCustomization = customizationStep && !wantsMenu && !selection &&
    (option === null || (option === 1 && !schoolItems.test(normalized) && !adventist.test(normalized)));
  if (minimumChoice || (option === 2 && !stayingInSchool) || stayingInCustomization) {
    const step = selection === 'menu' ? 0 : customizationStep;
    const result = customOrder({ step, body, request, minimumChoice, minimum, offeredMinimum: previous?.custom_minimum_offer,
      quantityPrompt: replies.customQuantity, closing: replies.closing });
    db.prepare("UPDATE chats SET option = 2, status = ?, owner = NULL, reminder = 0, alert = 0, step = ?, custom_minimum_offer = ? WHERE id = ?")
      .run(result.step ? 'natus' : 'resolvido', result.step, result.minimumOffer ?? null, id);
    if (result.contact) await sendContact(2);
    else await respond(result.message, false, null, false, result.buttons);
    return;
  }
  if (option === 6) return askInstitution(6);
  if (option === 3 || (awaitingJobSector && !selection && option === null && !wantsMenu)) {
    db.prepare("UPDATE chats SET option = 3, status = 'natus', owner = NULL, reminder = 0, alert = 0, step = ? WHERE id = ?")
      .run(jobSectorStep, id);
    await respond(jobSectorPrompt, false, null, jobSectorList);
    return;
  }
  if (schoolSelection || option === 1 || stayingInSchool) {
    const step = schoolSelection || requestedChoice === '1' ? 0 : schoolStep;
    const result = await schoolUniform({ step, body, request, location, profilePrompt: replies.schoolProfile });
    if (!demo && now() - at > 120000) return;
    db.prepare('UPDATE chats SET option = 1, status = ?, owner = NULL, reminder = 0, alert = 0, step = ? WHERE id = ?')
      .run(result.step ? 'natus' : 'resolvido', result.step, id);
    await respond(result.message, false, null, false, result.buttons);
    return;
  }
  if (option === null) {
    const asksMinimum = /\b(quantidade minima|pedido minimo|minimo de pecas)\b/.test(normalized);
    const asksLeadTime = /\b(prazo|quanto tempo|demora)\b/.test(normalized) && /\b(producao|fabricacao|produzir|fabricar|uniformes?|personalizad[oa]s?)\b/.test(normalized);
    if (asksMinimum || asksLeadTime) {
      const facts = [];
      if (asksMinimum) facts.push('A partir de ' + minimum + ' peças para produção personalizada. A quantidade pode variar conforme o modelo.');
      if (asksLeadTime) facts.push('O prazo médio de produção informado é de 45 a 60 dias, conforme o volume e a complexidade. A equipe pode confirmar o prazo do seu pedido.');
      await respond(facts.join('\n\n'));
      return;
    }
  }
  if (!inTracking || option || wantsMenu) {
    db.prepare("UPDATE chats SET option = ?, status = ?, owner = NULL, reminder = 0, alert = 0, step = ? WHERE id = ?")
      .run(option, contactCards[option] ? 'resolvido' : option === 4 ? 'pendente' : 'natus', option === 4 ? 1 : 0, id);
  }
  if (wantsMenu || needsOptions) {
    await showMenu();
    return;
  }
  if (option) {
    if (contactCards[option]) await sendContact(option);
    else await respond(replies.invoice, false);
    return;
  }
  const answer = automation.enabled && generateAnswer && await generateAnswer(body, automation.knowledge, minimum);
  if (answer) {
    await respond(answer);
    return;
  }
  await showMenu();
}

// Serialize incoming messages and operator actions while updating a conversation.
let pending = Promise.resolve();
function serial(action) {
  const result = pending.then(action);
  pending = result.catch(() => {});
  return result;
}

if (demo) {
  await incoming('Cliente de teste', '5');
  await incoming('Rastreamento de teste', '4');
  db.prepare("INSERT INTO chats (id, status, activity) VALUES ('Perguntas de teste', 'natus', ?)").run(now());
}

function reply(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function readBody(req, maximum = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maximum) fail(413, 'Mensagem muito grande.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function importExpedition(req, res) {
  if (!expedition) fail(503, 'O armazenamento da expedição ainda precisa ser configurado no servidor.');
  const startedAt = now();
  try {
    return reply(res, 200, expedition.importSnapshot(JSON.parse(await readBody(req, 4 * 1024 * 1024))));
  } catch (error) {
    if (error.status !== 409) expedition.recordFailure('importacao', startedAt);
    throw error;
  }
}


function contactName(value) {
  if (typeof value !== 'string') return '';
  return Array.from(value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).slice(0, 120).join('');
}

function syncSavedContacts(states) {
  if (!Array.isArray(states)) return;
  const save = db.prepare(`
    INSERT INTO whatsapp_saved_contacts (id, name, changed_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, changed_at = excluded.changed_at
    WHERE excluded.changed_at >= whatsapp_saved_contacts.changed_at
  `);
  for (const state of states) {
    if (state?.type !== 'contact' || !['add', 'remove'].includes(state.action)) continue;
    const phone = state.contact?.phone_number;
    const timestamp = state.metadata?.timestamp;
    if (typeof phone !== 'string' || !/^\+?\d{7,20}$/.test(phone) || !/^\d+$/.test(timestamp ?? '')) continue;
    const changedAt = Number(timestamp);
    if (!Number.isSafeInteger(changedAt) || changedAt <= 0) continue;
    const name = state.action === 'remove' ? null : contactName(state.contact?.full_name) || contactName(state.contact?.first_name);
    const id = digits(phone);
    if (save.run(id, name, changedAt).changes && state.action === 'add') protectContact(id);
  }
}

async function webhook(req, res, path) {
  if (demo || !env.META_APP_SECRET || !env.META_VERIFY_TOKEN || !env.META_PHONE_ID) fail(404, 'Webhook indisponível.');
  if (req.method === 'GET') return verifyWebhook(res, path, env.META_VERIFY_TOKEN);
  if (req.method !== 'POST') fail(405, 'Método inválido.');
  const raw = await readBody(req);
  const signature = 'sha256=' + createHmac('sha256', env.META_APP_SECRET).update(raw).digest('hex');
  if (!sameSecret(req.headers['x-hub-signature-256'] || '', signature)) fail(403, 'Assinatura inválida.');
  const event = JSON.parse(raw);
  const changes = (event.entry || []).flatMap(entry => entry.changes || []).filter(({ value }) => {
    const metadata = value?.metadata;
    return String(metadata?.phone_number_id) === phoneId &&
      (!metadata.display_phone_number || digits(metadata.display_phone_number) === digits(officialNumber));
  });
  await serial(async () => {
    // Contact updates and operator messages take priority over replies in the same delivery.
    for (const { field, value } of changes) {
      if (field === 'smb_app_state_sync') syncSavedContacts(value.state_sync);
    }
    const echoes = changes.filter(change => change.field === 'smb_message_echoes');
    const inbound = changes.filter(change => change.field === 'messages');
    for (const { field, value } of [...echoes, ...inbound]) {
      const manual = field === 'smb_message_echoes';
      const profiles = new Map();
      if (!manual && Array.isArray(value.contacts)) {
        for (const contact of value.contacts) {
          if (typeof contact?.wa_id !== 'string') continue;
          const name = contactName(contact.profile?.name);
          if (name) profiles.set(digits(contact.wa_id), name);
        }
      }
      for (const message of (manual ? value.message_echoes : value.messages) || []) {
        const address = manual ? message.to : message.from;
        if (typeof message.id !== 'string' || !message.id || !/^\+?\d{7,20}$/.test(address)) continue;
        const id = digits(address);
        if (!manual && (id === digits(officialNumber) || ['reaction', 'system', 'unsupported'].includes(message.type))) continue;
        const interactive = message.type === 'interactive' ? message.interactive : null;
        const listReply = interactive?.type === 'list_reply' ? interactive.list_reply : null;
        const buttonReply = interactive?.type === 'button_reply' ? interactive.button_reply : null;
        const messageText = typeof message.text?.body === 'string' ? message.text.body : '';
        const body = listReply?.id || buttonReply?.id || messageText || `[${message.type || 'Anexo'}]`;
        let selection = null;
        if (menuRows.some(row => row.id === listReply?.id)) selection = 'menu';
        else if (jobSectors.some(row => row.id === listReply?.id)) selection = 'job-sector';
        else if (isSchoolBuyerChoice(buttonReply?.id)) selection = 'school';
        else if (isSchoolIdentityChoice(buttonReply?.id)) selection = 'school-cnpj';
        else if (isCustomMinimumChoice(buttonReply?.id)) selection = 'custom-minimum';
        else if (trackingVotePattern.test(buttonReply?.id ?? '')) selection = 'tracking-feedback';
        const location = message.type === 'location' ? message.location : null;
        const at = Number(message.timestamp) * 1000;
        const receivedAt = now();
        if (!Number.isSafeInteger(at) || at <= 0 || at > receivedAt + 300000) continue;
        // A retried webhook must not trigger another outbound reply, even after a send error.
        if (!db.prepare('INSERT OR IGNORE INTO received VALUES (?)').run(message.id).changes) continue;
        const canReply = at >= receivedAt - 120000 &&
          ((message.type === 'text' && Boolean(messageText.trim())) || Boolean(selection || location));
        await incoming(id, body, manual, profiles.get(id) || null, at, canReply, selection, location);
      }
    }
  });
  reply(res, 200, { ok: true });
}

createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  try {
    const path = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && path.pathname === '/healthz') {
      return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('OK');
    }
    if (path.pathname === '/webhook') return await webhook(req, res, path);
    if (req.method === 'GET' && path.pathname === '/interface') {
      res.writeHead(302, { Location: '/interface/' });
      return res.end();
    }
    if (req.method === 'GET' && interfaceFiles.has(path.pathname)) {
      const [file, mime] = interfaceFiles.get(path.pathname);
      const body = readFileSync(new URL(file, publicDemo));
      res.writeHead(200, { 'Content-Type': mime });
      return res.end(body);
    }
    if (req.method === 'GET' && path.pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(page);
    }
    if (req.method === 'GET' && ['/cnpj-instituicao', '/assets/instituicoes.css'].includes(path.pathname)) {
      return serveInstitutionPage(res, path.pathname);
    }

    const token = /(?:^|;\s*)natus=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    const session = sessions.get(token);
    const method = req.method;
    if (method === 'POST' && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail(415, 'Use JSON.');
    if (method === 'POST' && path.pathname === '/api/cnpj-instituicao') {
      const { token: verificationToken, cnpj, action } = JSON.parse(await readBody(req, 1024)) ?? {};
      return await serial(async () => {
        const id = schoolIdentity.chatFor(verificationToken);
        const chat = id && get(id);
        if (!institutionStepActive(chat)) fail(410, 'Este formulário expirou. Informe o nome da instituição e o CNPJ na conversa do WhatsApp.');
        if (!demo && sabbathAt(now())) fail(409, 'O atendimento está em pausa. Tente novamente após o horário de atendimento.');
        if (!action) {
          const result = await schoolIdentity.verify(id, cnpj);
          return reply(res, 200, { ...result, message: schoolText(result.message) });
        }
        const result = advanceInstitution(id, action);
        if (!result) fail(409, 'Faça uma nova consulta antes de escolher esta opção.');
        if (result.contact) {
          const card = contactCards[1];
          const intro = result.message + '\n\n' + readAutomation().replies[contactReply[1]];
          try {
            if (!await send(id, intro)) throw new Error('Fora do horário');
            if (!await send(id, card.name + ' · +' + card.number, 'Natus', false, card)) throw new Error('Fora do horário');
            return reply(res, 200, { message: result.message + ' Enviamos o contato pelo WhatsApp.' });
          } catch {
            return reply(res, 200, { message: result.message, contact: { name: card.name, phone: card.number } });
          }
        }
        if (result.menu && !get(id).welcome_menu_sent) {
          try {
            if (await send(id, 'Olá!\n\n' + welcomeMenuPrompt, 'Natus', false, null, true)) {
              return reply(res, 200, { message: 'Volte ao WhatsApp para usar o cartão de opções recém-enviado.' });
            }
          } catch {
            return reply(res, 200, { message: 'Volte ao WhatsApp e digite “menu” para continuar.' });
          }
        }
        return reply(res, 200, { message: result.message });
      });
    }
    if (method === 'POST' && ['/api/expedicao/sync', '/api/expedicao/sync/failure'].includes(path.pathname)) {
      const token = env.NATUS_EXPEDITION_SYNC_TOKEN?.trim();
      if (!token || !sameSecret(req.headers.authorization || '', `Bearer ${token}`)) fail(401, 'Sincronização não autorizada.');
      if (path.pathname.endsWith('/failure')) {
        if (!expedition) fail(503, 'O armazenamento da expedição ainda precisa ser configurado no servidor.');
        const { reason, startedAt } = JSON.parse(await readBody(req, 1024));
        const receivedAt = now();
        if (!['preparo', 'envio'].includes(reason) || !Number.isSafeInteger(startedAt) ||
            startedAt > receivedAt + 300000 || startedAt < receivedAt - 3600000) fail(400, 'Registro de falha inválido.');
        expedition.recordFailure(reason, Math.min(startedAt, receivedAt));
        return reply(res, 200, { ok: true });
      }
      return await importExpedition(req, res);
    }
    if (method === 'POST' && path.pathname === '/api/login') {
      const key = req.socket.remoteAddress;
      const attempt = attempts.get(key);
      const count = attempt?.until > now() ? attempt.count : 0;
      if (count >= 10) fail(429, 'Aguarde um minuto e tente novamente.');
      attempts.set(key, { count: count + 1, until: now() + 60000 });
      const { password } = JSON.parse(await readBody(req)) ?? {};
      if (typeof password !== 'string' || !password || password.length > 1024) fail(400, 'Informe a senha do painel.');
      const supplied = scryptSync(password, panelSalt, panelHash.length);
      if (!timingSafeEqual(supplied, panelHash)) fail(401, 'Senha incorreta.');
      attempts.delete(key);
      const id = randomBytes(32).toString('hex');
      sessions.set(id, { name: admin.email, expiry: now() + 8 * 60 * 60 * 1000 });
      res.setHeader('Set-Cookie', `natus=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${demo ? '' : '; Secure'}`);
      return reply(res, 200, { ok: true });
    }
    if (!session || session.expiry <= now()) {
      if (method === 'GET' && ['/expedicao', '/instituicoes'].includes(path.pathname)) return res.writeHead(302, { Location: '/#access' }).end();
      fail(401, 'Entre para acessar o painel.');
    }
    if (method === 'GET' && path.pathname === '/instituicoes') {
      if (session.name !== admin.email) fail(403, 'Acesso restrito aos administradores.');
      return serveInstitutionPage(res, path.pathname);
    }
    if (path.pathname === '/api/instituicoes' && ['GET', 'POST'].includes(method)) {
      if (session.name !== admin.email) fail(403, 'Acesso restrito aos administradores.');
      if (method === 'POST') {
        const institution = schoolIdentity.save(JSON.parse(await readBody(req, 4096)), session.name);
        if (!institution) fail(400, 'Confira o CNPJ, o nome da instituição, o município, a UF e o status.');
        return reply(res, 200, { institution });
      }
      return reply(res, 200, { institutions: schoolIdentity.list() });
    }
    if (['/expedicao', '/api/expedicao', '/api/expedicao/rastreio'].includes(path.pathname)) {
      if (session.name !== admin.email) fail(403, 'Acesso restrito aos administradores.');
      if (method === 'GET' && path.pathname === '/expedicao') {
        return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(expeditionPage);
      }
      if (method === 'POST' && path.pathname === '/api/expedicao') return await importExpedition(req, res);
      if (!expedition) fail(503, 'O armazenamento da expedição ainda precisa ser configurado no servidor.');
      if (method === 'GET' && path.pathname === '/api/expedicao') {
        const query = path.searchParams.get('nf') || '';
        if (!/^\d{0,9}$/.test(query)) fail(400, 'Digite apenas o número da nota fiscal.');
        const carrier = path.searchParams.get('transportadora') || '';
        const status = path.searchParams.get('status') || '';
        const page = Number(path.searchParams.get('pagina') || '1');
        if (!Number.isSafeInteger(page) || page < 1) fail(400, 'Página inválida.');
        return reply(res, 200, expedition.list({ query, carrier, status, page }));
      }
      if (method === 'GET' && path.pathname === '/api/expedicao/rastreio') {
        const invoice = path.searchParams.get('nf');
        if (!/^\d{4,9}$/.test(invoice || '') || !expedition.shipment(invoice)) fail(404, 'NF sem emissor confirmado na base atual.');
        const result = await lookUpShipment(invoice);
        return reply(res, 200, { text: result?.text || result || 'A consulta está indisponível no momento.' });
      }
      fail(405, 'Operação indisponível.');
    }
    if (path.pathname === '/api/automation' && ['GET', 'POST'].includes(method)) {
      if (session.name !== admin.email) fail(403, 'Acesso restrito aos administradores.');
      if (method === 'POST') {
        const { manual, enabled, knowledge, replies, minimum } = JSON.parse(await readBody(req));
        const old = readAutomation();
        if (typeof enabled !== 'boolean' || typeof knowledge !== 'string' || knowledge.length > 12000 ||
            (manual !== undefined && Object.keys(routes).some(option => typeof manual?.[option] !== 'string' ||
              !manual[option].trim() || manual[option].length > 4096)) ||
            (replies !== undefined && Object.keys(defaultReplies).some(key => typeof replies?.[key] !== 'string' ||
              !replies[key].trim() || replies[key].length > 900)) ||
            (minimum !== undefined && (!Number.isSafeInteger(minimum) || minimum < 1 || minimum > 999999))) {
          fail(400, 'Revise os textos, a quantidade mínima e o tamanho da base da NVC.');
        }
        const config = { manual: Object.fromEntries(Object.keys(routes).map(option => [option, (manual ?? old.manual)[option]])),
          replies: Object.fromEntries(Object.keys(defaultReplies).map(key => [key, (replies ?? old.replies)[key].trim()])),
          minimum: minimum ?? old.minimum, enabled, knowledge: knowledge.trim() };
        settingsDb.prepare('INSERT OR REPLACE INTO automation_settings VALUES (1, ?)').run(JSON.stringify(config));
      }
      return reply(res, 200, { ...readAutomation(), aiConfigured: Boolean(generateAnswer) });
    }
    if (method === 'GET' && path.pathname === '/api/chats') {
      const chatId = path.searchParams.get('id');
      return reply(res, 200, {
        name: session.name, demo, officialNumber, canConfigure: session.name === admin.email,
        chats: db.prepare(`
          SELECT c.id, NULLIF(saved.name, '') AS savedName, COALESCE(NULLIF(saved.name, ''), c.profile_name, c.id) AS displayName,
            c.status, c.owner, c.option, c.activity, c.alert,
            latest.body AS preview, latest.at AS last_at,
            (SELECT COUNT(*) FROM messages m WHERE m.chat = c.id AND m.actor = 'Cliente'
              AND m.internal = 0 AND m.id > COALESCE(r.last_message, 0)) AS unread
          FROM chats c
          LEFT JOIN whatsapp_saved_contacts saved ON saved.id = c.id
          LEFT JOIN chat_reads r ON r.chat = c.id AND r.agent = ?
          LEFT JOIN messages latest ON latest.id = (
            SELECT id FROM messages WHERE chat = c.id AND internal = 0 ORDER BY at DESC, id DESC LIMIT 1
          )
          ORDER BY c.alert DESC, COALESCE(latest.at, c.activity) DESC
        `).all(session.name),
        messages: chatId ? db.prepare('SELECT id, actor, body, at FROM messages WHERE chat = ? AND internal = 0 ORDER BY id').all(chatId) : [],
        trackingHandoff: trackingHandoff(chatId),
      });
    }
    if (method !== 'POST' || path.pathname !== '/api/action') fail(404, 'Página indisponível.');
    const { id, action, body } = JSON.parse(await readBody(req));
    if (action === 'logout') {
      sessions.delete(token);
      return reply(res, 200, { ok: true });
    }

    await serial(async () => {
      const chat = get(id);
      if (!chat) fail(404, 'Conversa indisponível.');
      if (action === 'read') {
        if (!Number.isSafeInteger(body) || !db.prepare('SELECT 1 FROM messages WHERE chat = ? AND id = ?').get(id, body)) {
          fail(400, 'Mensagem indisponível.');
        }
        db.prepare(`
          INSERT INTO chat_reads (chat, agent, last_message) VALUES (?, ?, ?)
          ON CONFLICT(chat, agent) DO UPDATE SET last_message = MAX(last_message, excluded.last_message)
        `).run(id, session.name, body);
        return;
      }
      if (action === 'demo' && demo) {
        if (typeof body !== 'string' || !body.trim() || body.length > 4096) fail(400, 'Digite uma mensagem.');
        await incoming(id, body);
        return;
      }
      if (action === 'demo-whatsapp' && demo) {
        if (typeof body !== 'string' || !body.trim() || body.length > 4096) fail(400, 'Digite uma mensagem.');
        await incoming(id, body, true);
        return;
      }
      if (action === 'demo-reminder' && demo) {
        db.prepare('UPDATE chats SET activity = ? WHERE id = ?').run(now() - 20 * 60 * 1000, id);
        return;
      }
      if (chat.status === 'humano' && chat.owner !== session.name && chat.owner !== 'WhatsApp Business') fail(409, 'Outro atendente assumiu esta conversa.');
      if (action === 'claim') {
        const at = now();
        db.prepare(`
          UPDATE chats SET status = 'humano', manual_pause = 1, automation_opt_in = 0,
            owner = ?, activity = ?, operator_at = ?, alert = 0 WHERE id = ?
        `).run(session.name, at, Math.floor(at / 1000) * 1000, id);
      } else if (action === 'release' && chat.status === 'humano') {
        fail(409, 'Para devolver ao chatbot, escreva “Natus”.');
      } else if (action === 'resolve') {
        db.prepare(`
          UPDATE chats SET status = 'resolvido', alert = 0, step = 0, tracking_invoice = NULL, tracking_carrier = NULL,
            tracking_cnpj = NULL, tracking_queued_at = NULL, custom_minimum_offer = NULL WHERE id = ?
        `).run(id);
      } else if (action === 'send' && chat.status === 'humano' && chat.owner === session.name) {
        if (typeof body !== 'string' || !body.trim() || body.length > 4096) fail(400, 'Digite uma mensagem de até 4.096 caracteres.');
        if (resumeCommand(body)) {
          resumeChatbot(id, Math.floor(now() / 1000) * 1000);
        } else {
          await send(id, body.trim(), session.name);
          db.prepare('UPDATE chats SET activity = ?, alert = 0 WHERE id = ?').run(now(), id);
        }
      } else {
        fail(409, 'A ação não está disponível para esta conversa.');
      }
    });
    reply(res, 200, { ok: true });
  } catch (error) {
    if (!error.status) console.error(error.message);
    reply(res, error.status || (error instanceof SyntaxError ? 400 : 502),
      { error: error.status ? error.message : error instanceof SyntaxError ? 'Dados inválidos.' : 'Falha na operação. Consulte o servidor.' });
  }
}).listen(port, host, () => {
  const url = render ? `http://${host}:${port}/` : `http://127.0.0.1:${port}/`;
  console.log(`Natus em ${url}`);
  if (process.platform === 'win32' && process.argv.includes('--open')) {
    execFile('explorer.exe', [url], { windowsHide: true });
  }
});

setInterval(() => {
  schoolIdentity.expire();
  for (const [key, session] of sessions) if (session.expiry <= now()) sessions.delete(key);
  for (const [key, attempt] of attempts) if (attempt.until <= now()) attempts.delete(key);
  for (const [key, attempt] of trackingAttempts) if (attempt.until <= now()) trackingAttempts.delete(key);
}, 15000).unref();
