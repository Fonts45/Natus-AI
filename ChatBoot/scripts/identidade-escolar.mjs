import { createHash, randomBytes } from 'node:crypto';
import { formatCnpj, validCnpj } from './cnpj.mjs';

export const schoolIdentityStep = 4;
export const schoolIdentityActions = {
  verify: { id: 'school-cnpj-support', title: 'Solicitar verificação' },
  retry: { id: 'school-cnpj-retry', title: 'Informar outro CNPJ' },
  menu: { id: 'school-cnpj-menu', title: 'Voltar ao menu' },
  continue: { id: 'school-cnpj-continue', title: 'Uniformes escolares' },
};
export const isSchoolIdentityChoice = id => Object.values(schoolIdentityActions).some(action => action.id === id);
const fallbackActions = [schoolIdentityActions.verify, schoolIdentityActions.retry, schoolIdentityActions.menu];
const retryActions = [schoolIdentityActions.retry];
const statuses = ['pendente', 'aprovado', 'revogado'];
const cadastralStatuses = [1, 2, 3, 4, 8];
const safeText = (value, size = 180) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f*_~`]/g, ' ').trim().slice(0, size) : '';
const normalized = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const institutionName = value => normalized(value).replace(/[^a-z0-9]+/g, ' ').trim();
const schoolName = value => institutionName(value).replace(/\b(?:da|das|de|do|dos)\b\s*/g, '').trim();
// O Diário Oficial do RJ de 05/10/2026, p. 19, relaciona a filial ao colégio e ao nome anterior.
const knownInstitutions = new Map([
  ['73686370001250', [
    'IPAE', 'Instituto Petropolitano Adventista de Ensino', 'Colégio Adventista de Petrópolis',
    'Colégio Adventista de Petrópolis/RJ Campus Residencial',
  ]],
  // Econodata (CNPJ da filial) e Educação Adventista (itaborai.educacaoadventista.org.br).
  ['73686370019206', ['CAIT', 'Colégio Adventista de Itaboraí']],
]);
// Raízes de mantenedoras documentadas em editais publicados pela Educação Adventista.
const adventistMaintainerRoots = new Set(['73686370', '76726884', '60833910', '87115838']);
const digest = token => createHash('sha256').update(token).digest('hex');

async function lookupInstitution(cnpj, econodataToken) {
  if (econodataToken) {
    try {
      const url = new URL('https://api.econodata.com.br/v4/companies/search');
      url.searchParams.set('cnpj', cnpj);
      url.searchParams.set('campos', 'cadastro.nomeFantasia,cadastro.situacao,cadastro.cnaePrimario');
      const response = await fetch(url.href, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${econodataToken}` },
        redirect: 'error', signal: AbortSignal.timeout(1800),
      });
      if (response.ok) {
        const data = (await response.json())?.empresa;
        const record = data?.cadastro;
        if (validCnpj(data?.cnpj) === cnpj && record?.situacao &&
            (record.situacao !== 'ATIVA' || (record.nomeFantasia && record.cnaePrimario?.codigo))) {
          return { active: record.situacao === 'ATIVA', name: safeText(record.nomeFantasia), cnae: record.cnaePrimario?.codigo };
        }
      }
    } catch {
      // O atendimento pode seguir pela fonte pública quando a Econodata estiver indisponível.
    }
  }
  try {
    const response = await fetch('https://minhareceita.org/' + cnpj, {
      headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(2500),
    });
    if (response.status === 404) return { active: false };
    if (!response.ok) return null;
    const data = await response.json();
    const status = Number(data?.situacao_cadastral);
    if (validCnpj(data?.cnpj) !== cnpj || !cadastralStatuses.includes(status)) return null;
    return { active: status === 2, name: safeText(data.nome_fantasia), cnae: data.cnae_fiscal };
  } catch {
    return null;
  }
}

async function cadastralLookup(cnpj) {
  try {
    const response = await fetch('https://brasilapi.com.br/api/cnpj/v1/' + cnpj, {
      headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200 && response.status !== 404) return null;
    if (!response.headers.get('content-type')?.includes('application/json')) return null;
    const data = await response.json();
    if (response.status === 404) {
      return /n[aã]o (?:foi )?(?:encontrad|localizad)|not[_ -]?found/i.test([data?.type, data?.name, data?.message].join(' '))
        ? { found: false } : null;
    }
    const status = Number(data?.situacao_cadastral);
    const company = safeText(data?.razao_social);
    if (validCnpj(data?.cnpj) !== cnpj || !company || !cadastralStatuses.includes(status)) return null;
    return {
      found: true, cnpj, company, status, tradeName: safeText(data.nome_fantasia),
      city: safeText(data.municipio), uf: safeText(data.uf, 2),
      cnae: String(data.cnae_fiscal ?? ''), activity: safeText(data.cnae_fiscal_descricao),
    };
  } catch {
    return null;
  }
}

export function createSchoolIdentity(db, { econodataToken } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS school_institutions (
      cnpj TEXT PRIMARY KEY, institution TEXT NOT NULL, maintainer TEXT NOT NULL, city TEXT NOT NULL, uf TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pendente', 'aprovado', 'revogado')),
      reviewed_at INTEGER NOT NULL, reviewer TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS school_cnpj_requests (
      chat TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL,
      cnpj TEXT, outcome TEXT, indication INTEGER NOT NULL DEFAULT 0
    );
  `);
  const attempts = new Map();
  const expire = () => {
    const now = Date.now();
    db.prepare('DELETE FROM school_cnpj_requests WHERE expires <= ?').run(now);
    for (const [chat, attempt] of attempts) if (attempt.until <= now) attempts.delete(chat);
  };
  const request = chat => db.prepare('SELECT * FROM school_cnpj_requests WHERE chat = ? AND expires > ?').get(chat, Date.now());
  const institution = cnpj => db.prepare('SELECT * FROM school_institutions WHERE cnpj = ?').get(cnpj);

  return {
    expire,
    open(chat) {
      const token = randomBytes(24).toString('base64url');
      db.prepare(`
        INSERT INTO school_cnpj_requests (chat, token_hash, expires) VALUES (?, ?, ?)
        ON CONFLICT(chat) DO UPDATE SET token_hash = excluded.token_hash, expires = excluded.expires,
          cnpj = NULL, outcome = NULL, indication = 0
      `).run(chat, digest(token), Date.now() + 30 * 60 * 1000);
      return token;
    },
    chatFor(token) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
      return db.prepare('SELECT chat FROM school_cnpj_requests WHERE token_hash = ? AND expires > ?')
        .get(digest(token), Date.now())?.chat;
    },
    close(chat) {
      db.prepare('DELETE FROM school_cnpj_requests WHERE chat = ?').run(chat);
    },
    request,
    list() {
      return db.prepare('SELECT * FROM school_institutions ORDER BY institution COLLATE NOCASE, cnpj').all();
    },
    save(data, reviewer) {
      const cnpj = validCnpj(data?.cnpj);
      const name = safeText(data?.institution);
      const maintainer = safeText(data?.maintainer);
      const city = safeText(data?.city);
      const uf = safeText(data?.uf, 3).toUpperCase();
      const status = data?.status;
      if (!cnpj || !name || !city || !/^(AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO)$/.test(uf) || !statuses.includes(status)) return null;
      db.prepare(`
        INSERT INTO school_institutions VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cnpj) DO UPDATE SET institution = excluded.institution, maintainer = excluded.maintainer,
          city = excluded.city, uf = excluded.uf, status = excluded.status,
          reviewed_at = excluded.reviewed_at, reviewer = excluded.reviewer
      `).run(cnpj, name, maintainer, city, uf, status, Date.now(), reviewer);
      return institution(cnpj);
    },
    approved(cnpj) {
      return institution(cnpj)?.status === 'aprovado';
    },
    async checkInstitution(name, input) {
      const cnpj = validCnpj(input);
      if (!cnpj) return 'invalido';
      const registered = institution(cnpj);
      const knownNames = knownInstitutions.get(cnpj);
      if (registered && registered.status !== 'aprovado') return 'nao-confirmado';
      const submittedName = schoolName(name);
      if (registered || knownNames) {
        const names = [registered?.institution, registered?.maintainer, ...(knownNames ?? [])];
        return submittedName && names.some(value => value && schoolName(value) === submittedName) ? 'confirmado' : 'divergente';
      }
      if (!adventistMaintainerRoots.has(cnpj.slice(0, 8))) return 'nao-confirmado';
      const record = await lookupInstitution(cnpj, econodataToken);
      if (!record) return 'indisponivel';
      if (!record.active || !/^85/.test(String(record.cnae).replace(/\D/g, ''))) return 'nao-confirmado';
      const tradeName = schoolName(record.name);
      if (!/\badventista\b/.test(tradeName) || !/\b(?:colegio|escola|centro|instituto|educacao|faculdade|universidade)\b/.test(tradeName)) return 'nao-confirmado';
      return tradeName === submittedName ? 'confirmado' : 'divergente';
    },
    async verify(chat, input) {
      const cnpj = validCnpj(input);
      let indication = false;
      const saveResult = (outcome, message, actions) => {
        db.prepare('UPDATE school_cnpj_requests SET cnpj = ?, outcome = ?, indication = ? WHERE chat = ?')
          .run(cnpj, outcome, Number(indication), chat);
        return { outcome, message, actions };
      };
      const now = Date.now();
      const current = attempts.get(chat);
      const attempt = current?.until > now ? current : { until: now + 15 * 60 * 1000, count: 0 };
      if (attempt.count >= 5) {
        db.prepare("UPDATE school_cnpj_requests SET outcome = 'limite' WHERE chat = ?").run(chat);
        return { outcome: 'limite', message: 'Você atingiu o limite de tentativas. Aguarde alguns minutos ou solicite a verificação pela equipe.', actions: fallbackActions };
      }
      attempt.count++;
      attempts.set(chat, attempt);
      if (!cnpj) return saveResult('invalido', 'Não conseguimos validar o CNPJ informado. Confira os dados e tente novamente.', retryActions);
      const record = await cadastralLookup(cnpj);
      if (!record) return saveResult('indisponivel', 'A consulta ao CNPJ está indisponível no momento. Você pode tentar novamente ou solicitar uma verificação com nossa equipe.', fallbackActions);
      if (!record.found) return saveResult('inexistente', 'Não conseguimos localizar um cadastro válido com o CNPJ informado. Confira os dados e tente novamente.', retryActions);
      if (record.status !== 2) return saveResult('irregular', 'Identificamos o CNPJ informado, mas sua situação cadastral não consta como ativa.\n\nPara continuar, podemos encaminhar seu atendimento à nossa equipe comercial.', fallbackActions);

      const approved = institution(cnpj);
      const affiliation = normalized([record.company, record.tradeName].join(' '));
      const education = /^85/.test(record.cnae) || /educa|ensino|escola|colegio/.test(normalized(record.activity));
      const adventist = /adventista/.test(affiliation);
      indication = adventist && (education || /instituicao|associacao|mantenedora|educa|ensino/.test(affiliation));
      if (approved?.status === 'aprovado') {
        return saveResult('aprovado', [
          'Instituição identificada com sucesso!',
          '*Instituição:* ' + approved.institution,
          '*CNPJ:* ' + formatCnpj(cnpj),
          '*Situação cadastral:* Ativa',
          '*Vínculo institucional:* Rede Adventista confirmada.',
          'Agora podemos continuar seu atendimento. Como podemos ajudar?',
        ].join('\n\n'), [schoolIdentityActions.continue, schoolIdentityActions.menu]);
      }
      return saveResult('nao-confirmado', [
        'Identificamos o cadastro da sua instituição!',
        '*Razão social:* ' + record.company,
        '*Situação cadastral:* Ativa',
        'Entretanto, ainda não conseguimos confirmar automaticamente seu vínculo com a Rede Adventista de Educação.',
        'Deseja solicitar uma verificação com nossa equipe?',
      ].join('\n\n'), fallbackActions);
    },
  };
}
