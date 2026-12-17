import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { formatCnpj, getNumericCnpj, validCnpj } from './cnpj.mjs';
import { createSchoolIdentity, schoolIdentityActions } from './identidade-escolar.mjs';

const numeric = '00000000000191';
const branch = '00000000000272';
const alphanumeric = '12ABC34501DE35';
const fixture = {
  cnpj: numeric, razao_social: 'Associação da Igreja Adventista de teste', nome_fantasia: 'Escola de teste',
  situacao_cadastral: 2, municipio: 'São Paulo', uf: 'SP', cnae_fiscal: 8513900, cnae_fiscal_descricao: 'Ensino fundamental',
};

test('valida e formata os dois tipos de CNPJ sem alterar o leitor de expedição', () => {
  assert.equal(validCnpj('00.000.000/0001-91'), numeric);
  assert.equal(validCnpj('12.abc.345/01de-35'), alphanumeric);
  assert.equal(formatCnpj(alphanumeric), '12.ABC.345/01DE-35');
  assert.equal(validCnpj('12.ABC.345/01DE-36'), null);
  assert.equal(validCnpj('00.000.000/0000-00'), null);
  assert.equal(getNumericCnpj('CNPJ 00.000.000/0001-91'), numeric);
});

test('consulta cadastro ativo e só confirma CNPJ integral aprovado', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const identity = createSchoolIdentity(db);
  const token = identity.open('chat');
  assert.equal(identity.chatFor(token), 'chat');
  assert.equal(identity.chatFor('token-incorreto'), null);
  let data = fixture;
  let status = 200;
  const lookup = t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /^https:\/\/brasilapi\.com\.br\/api\/cnpj\/v1\//);
    return Response.json(data, { status });
  });
  assert.equal((await identity.verify('chat', 'inválido')).outcome, 'invalido');
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal((await identity.verify('chat', numeric)).outcome, 'nao-confirmado');
  assert.equal(identity.request('chat').indication, 1);
  const record = {
    cnpj: numeric, institution: 'Unidade de teste', city: 'São Paulo', uf: 'SP', status: 'aprovado',
  };
  assert.equal(identity.save(record, 'Equipe de teste').reviewer, 'Equipe de teste');
  const school = await identity.verify('chat', numeric);
  assert.match(school.message, /Rede Adventista confirmada/);
  assert.deepEqual(school.actions, [schoolIdentityActions.continue, schoolIdentityActions.menu]);
  data = { ...fixture, cnpj: branch };
  assert.equal((await identity.verify('chat', branch)).outcome, 'nao-confirmado');
  data = { ...fixture, cnpj: alphanumeric };
  assert.equal((await identity.verify('chat', alphanumeric)).outcome, 'nao-confirmado');
  assert.equal((await identity.verify('chat', alphanumeric)).outcome, 'limite');
  assert.equal(lookup.mock.callCount(), 4);

  identity.open('review');
  data = { ...fixture, situacao_cadastral: 4 };
  assert.equal((await identity.verify('review', numeric)).outcome, 'irregular');
  data = { message: 'CNPJ não encontrado' };
  status = 404;
  assert.equal((await identity.verify('review', numeric)).outcome, 'inexistente');
  status = 503;
  assert.equal((await identity.verify('review', numeric)).outcome, 'indisponivel');
  assert.equal(identity.save({ ...record, status: 'revogado' }, 'Outra conta de teste').status, 'revogado');
  status = 200;
  data = fixture;
  assert.equal((await identity.verify('review', numeric)).outcome, 'nao-confirmado');

  identity.close('chat');
  assert.equal(identity.chatFor(token), undefined);
});

test('confere o nome da instituição com o CNPJ completo nos atendimentos de uniformes', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const identity = createSchoolIdentity(db);
  assert.equal(await identity.checkInstitution('IPAE', '73.686.370/0012-50'), 'confirmado');
  assert.equal(await identity.checkInstitution('Instituto Petropolitano Adventista de Ensino', '73686370001250'), 'confirmado');
  assert.equal(await identity.checkInstitution('Colégio Adventista de outra cidade', '73686370001250'), 'divergente');
  assert.equal(await identity.checkInstitution('CAIT', '73.686.370/0192-06'), 'confirmado');
  assert.equal(await identity.checkInstitution('Colégio Adventista Itaboraí', '73686370019206'), 'confirmado');
  assert.equal(await identity.checkInstitution('CAIT', '73686370001250'), 'divergente');
  assert.equal(await identity.checkInstitution('CAIT', '02.781.113/0001-05'), 'nao-confirmado');
  assert.equal(await identity.checkInstitution('IPAE', '73.686.370/0012-51'), 'invalido');

  const record = { cnpj: numeric, institution: 'Colégio de teste', maintainer: 'Mantenedora de teste',
    city: 'São Paulo', uf: 'SP', status: 'aprovado' };
  identity.save(record, 'Equipe de teste');
  assert.equal(await identity.checkInstitution('  COLEGIO de TESTE ', numeric), 'confirmado');
  assert.equal(await identity.checkInstitution('Mantenedora de teste', numeric), 'confirmado');
  assert.equal(await identity.checkInstitution('IPAE', numeric), 'divergente');
  identity.save({ ...record, cnpj: '73686370001250', status: 'revogado' }, 'Equipe de teste');
  assert.equal(await identity.checkInstitution('IPAE', '73686370001250'), 'nao-confirmado');
});

test('consulta a filial exata, confere atividade e usa a fonte pública se a Econodata falhar', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const cnpj = '73686370019893';
  const name = 'Escola Adventista da Serra';
  const identity = createSchoolIdentity(db, { econodataToken: 'token-simulado' });
  let econodataStatus = 200;
  let returnedCnpj = cnpj;
  let publicStatus = 200;
  let activity = 8513900;
  let cadastralStatus = 2;
  const lookup = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const endpoint = new URL(url);
    if (endpoint.origin === 'https://api.econodata.com.br') {
      assert.equal(endpoint.pathname, '/v4/companies/search');
      assert.equal(endpoint.searchParams.get('cnpj'), cnpj);
      assert.equal(options.headers.Authorization, 'Bearer token-simulado');
      return Response.json({ empresa: { cnpj: returnedCnpj, cadastro: {
        nomeFantasia: name, situacao: 'ATIVA', cnaePrimario: { codigo: 'P-8513-9/00' },
      } } }, { status: econodataStatus });
    }
    assert.equal(url, 'https://minhareceita.org/' + cnpj);
    assert.equal(options.headers.Authorization, undefined);
    return Response.json({ cnpj, nome_fantasia: name, situacao_cadastral: cadastralStatus, cnae_fiscal: activity }, { status: publicStatus });
  });
  assert.equal(await identity.checkInstitution(name, cnpj), 'confirmado');
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(await identity.checkInstitution('CAIT', cnpj), 'divergente');
  returnedCnpj = '73686370019206';
  assert.equal(await identity.checkInstitution(name, cnpj), 'confirmado');
  econodataStatus = 429;
  activity = 4711301;
  assert.equal(await identity.checkInstitution(name, cnpj), 'nao-confirmado');
  activity = 8513900;
  cadastralStatus = 4;
  assert.equal(await identity.checkInstitution(name, cnpj), 'nao-confirmado');
  publicStatus = 503;
  assert.equal(await identity.checkInstitution(name, cnpj), 'indisponivel');
});
