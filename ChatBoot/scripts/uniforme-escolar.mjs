const catalogUrl = 'https://api-usuario.educacaoadventista.org.br/api/v1/encontre-uma-escola/localizacao';
const schoolFinder = 'https://www.encontreumaescola.com.br/mapa';
const schoolTypes = new Set(['Escola', 'Colégio', 'Internato']);
const verifiedMapLocations = new Map([
  // O campus e o endereço constam no site do colégio.
  // https://ipae.org.br/o-colegio/
  ['ipae', {
    name: 'IPAE – Colégio Adventista de Petrópolis',
    address: 'Rodovia BR-040, km 68, Araras, Petrópolis - RJ, CEP 25725-650',
    placeId: 'ChIJAaokwloHmQARbxzewAsi0So',
  }],
  // CEP da rua publicado no projeto pedagógico da rede e confirmado no Google Maps.
  // https://s.educacaoadventista.org.br/escola/arquivos/QFiIP1zHVEtXpEuEVLvc5mHP8MeDY2vbdq3znP9C.pdf#page=128
  ['itaborai', {
    address: 'Rua Desembargador Ferreira Pinto, 721, Centro, Itaboraí - RJ, CEP 24800-205',
  }],
]);
const profileStep = 1;
const cnpjStep = 2;
const addressStep = 3;

const buyerButtons = [
  { id: 'school-family', title: 'Pessoa física' },
  { id: 'school-institution', title: 'Instituição da rede' },
];
export const isSchoolBuyerChoice = id => buyerButtons.some(button => button.id === id);
const familyPattern = /\b(?:pessoa fisica|sou (?:uma? )?(?:pai|mae|alun[oa])|responsavel (?:por |pelo |pela )?(?:um |uma )?alun[oa]|meu filho|minha filha|compra particular|para uso pessoal)\b/;
const institutionPattern = /^(?:instituicao(?: da rede)?|pessoa juridica|empresa|sou da escola)$|\b(?:represento (?:a|uma) (?:escola|colegio|instituicao)|(?:falo|compro) em nome d[ao] (?:escola|colegio|instituicao)|sou d[ao] (?:secretaria|direcao|compras))\b/;
const cnpjPattern = /(?<![\p{L}\p{N}])(?:\d{14}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})(?![\p{L}\p{N}])/u;
const cepPattern = /\b\d{5}-?\d{3}\b/;
const statePattern = /^(?:AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MG|MS|MT|PA|PB|PE|PI|PR|RJ|RN|RO|RR|RS|SC|SE|SP|TO)$/;
const distanceFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });

const familyPolicy = 'Vendemos uniformes escolares exclusivamente para instituições da Rede Adventista.';
const askAddress = 'Para encontrar uma escola próxima, envie seu CEP, informe rua, cidade e UF ou compartilhe sua localização pelo WhatsApp.';
const askCnpj = 'Qual é o CNPJ da unidade ou da mantenedora da Rede Adventista?';
export const schoolProfilePrompt = 'Você procura uniforme escolar para uso pessoal ou representa uma instituição da Rede Adventista?';

const normalize = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const digits = value => String(value ?? '').replace(/\D/g, '');

function coordinates(latitude, longitude) {
  if (String(latitude ?? '').trim() === '' || String(longitude ?? '').trim() === '') return null;
  const lat = Number(latitude);
  const lng = Number(longitude);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0) ? { lat, lng } : null;
}

async function readJson(url, options = {}) {
  try {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(4000) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

function distanceScore(from, to) {
  // The haversine term preserves the ordering of distances along Earth's surface.
  const radians = degrees => degrees * Math.PI / 180;
  return Math.sin(radians(to.lat - from.lat) / 2) ** 2 +
    Math.cos(radians(from.lat)) * Math.cos(radians(to.lat)) * Math.sin(radians(to.lng - from.lng) / 2) ** 2;
}

function parseAddress(body) {
  if (body.length > 240) return null;
  const address = body.trim().match(/^(?<street>[\p{L}\d .'ºª-]+),\s*(?:[^,\r\n]+,\s*)*(?<city>[\p{L} .'-]+?)[\s,/–-]+(?<uf>[a-z]{2})[.!]?$/iu)?.groups;
  if (!address) return null;
  const { street, city } = address;
  const uf = address.uf.toUpperCase();
  if (street.length < 3 || city.trim().length < 3 || !statePattern.test(uf)) return null;
  return { street: street.trim(), city: city.trim(), uf };
}

async function findCep(address) {
  const path = [address.uf, address.city, address.street].map(encodeURIComponent).join('/');
  const matches = await readJson('https://viacep.com.br/ws/' + path + '/json/');
  if (!Array.isArray(matches)) return null;
  const exact = matches.filter(row => normalize(row.logradouro) === normalize(address.street) &&
    normalize(row.localidade) === normalize(address.city) && row.uf === address.uf);
  const ceps = new Set(exact.map(row => digits(row.cep)).filter(cep => /^\d{8}$/.test(cep)));
  return ceps.size === 1 ? [...ceps][0] : null;
}

async function googleDrivingRoute(key, originWaypoint, destinationWaypoint) {
  if (!key) return null;
  const response = await readJson('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': 'routes.distanceMeters,geocodingResults',
    },
    body: JSON.stringify({ origin: originWaypoint, destination: destinationWaypoint, travelMode: 'DRIVE' }),
  });
  const { origin, destination } = response?.geocodingResults ?? {};
  if ([origin, destination].some(waypoint => waypoint?.partialMatch || waypoint?.geocoderStatus?.code)) return null;
  const meters = response?.routes?.[0]?.distanceMeters;
  return Number.isInteger(meters) && meters >= 0 ? { meters, originPlaceId: origin?.placeId } : null;
}

async function schoolRouteMessage(school, intro, originText, sharedPoint, routesKey) {
  const verified = verifiedMapLocations.get(school.dominio);
  const name = verified?.name ?? school.nome;
  const address = verified?.address ??
    [school.endereco, school.cidade + ' - ' + school.estado, school.cep].filter(Boolean).join(', ');
  const map = new URL('https://www.google.com/maps/dir/');
  map.searchParams.set('api', '1');
  map.searchParams.set('origin', sharedPoint ? sharedPoint.lat + ',' + sharedPoint.lng : originText);
  map.searchParams.set('destination', name + ', ' + address);
  if (verified?.placeId) map.searchParams.set('destination_place_id', verified.placeId);
  map.searchParams.set('travelmode', 'driving');
  if (map.href.length > 2048) return null;

  const originWaypoint = sharedPoint
    ? { location: { latLng: { latitude: sharedPoint.lat, longitude: sharedPoint.lng } } }
    : { address: originText };
  const destinationWaypoint = verified?.placeId ? { placeId: verified.placeId } : { address };
  const route = await googleDrivingRoute(routesKey, originWaypoint, destinationWaypoint);
  if (route?.originPlaceId) map.searchParams.set('origin_place_id', route.originPlaceId);

  const distance = route
    ? distanceFormat.format(route.meters < 1000 ? route.meters : route.meters / 1000) +
      (route.meters < 1000 ? ' m' : ' km') + ' de carro, segundo o Google Maps'
    : 'Abra o Google Maps para ver a distância e o percurso de carro.';
  return intro + '\n\n*' + name + '*\n' + address +
    '\n\n*Ponto de partida*\n' + originText + '\n\n' + distance + '\n' + map +
    '\n\nConsulte a secretaria da escola sobre como adquirir o uniforme.';
}

export function createSchoolUniformFlow({ routesKey = '' } = {}) {
  let schools = [];
  let refreshAt = 0;
  async function schoolDirectory() {
    if (Date.now() < refreshAt) return schools;
    const catalog = await readJson(catalogUrl);
    const entries = catalog?.result?.data;
    if (Array.isArray(entries) && entries.length) {
      schools = entries.filter(school => schoolTypes.has(school?.entidade) && school.nome && school.endereco && school.cidade &&
        statePattern.test(school.estado)).map(school => ({ ...school, point: coordinates(school.latitude, school.longitude) }));
      refreshAt = Date.now() + 12 * 60 * 60 * 1000;
    } else {
      refreshAt = Date.now() + 60 * 1000;
    }
    return schools;
  }

  async function locateSchool(body, location) {
    const sharedPoint = coordinates(location?.latitude, location?.longitude);
    const rawCep = body.match(cepPattern)?.[0];
    const withoutCep = body.replace(/[,;\s]+(?:cep\s*)?\d{5}-?\d{3}[.!]?\s*$/i, '');
    const address = sharedPoint ? null : parseAddress(withoutCep);
    if (!sharedPoint && ((!rawCep && !address) || body.length > 240)) return null;
    const originText = sharedPoint ? 'Localização compartilhada no WhatsApp' : body.trim().replace(/\s+/g, ' ');
    const [directory, cep] = await Promise.all([
      schoolDirectory(),
      rawCep ? digits(rawCep) : address ? findCep(address) : null,
    ]);
    if (!directory.length) return null;

    const postal = !sharedPoint && cep ? await readJson('https://cep.awesomeapi.com.br/json/' + cep) : null;
    const postalPoint = coordinates(postal?.lat, postal?.lng);
    const matchesCity = !address || !postal?.city ||
      (normalize(address.city) === normalize(postal.city) && address.uf === postal.state);
    const origin = sharedPoint ?? (matchesCity ? postalPoint : null);
    if (origin) {
      let nearest = null;
      let best = Infinity;
      for (const school of directory) {
        if (!school.point) continue;
        const distance = distanceScore(origin, school.point);
        if (distance < best) {
          nearest = school;
          best = distance;
        }
      }
      if (nearest) {
        return schoolRouteMessage(nearest, 'A unidade mais próxima que encontrei', originText, sharedPoint, routesKey);
      }
    }

    const sameCep = cep ? directory.filter(school => digits(school.cep) === cep) : [];
    if (sameCep.length === 1 && matchesCity) {
      return schoolRouteMessage(sameCep[0], 'Unidade no CEP informado', originText, sharedPoint, routesKey);
    }

    const cepLocation = cep && !postal?.city ? await readJson('https://viacep.com.br/ws/' + cep + '/json/') : null;
    const city = address?.city ?? postal?.city ?? cepLocation?.localidade;
    const state = address?.uf ?? postal?.state ?? cepLocation?.uf;
    const inCity = city && state ? directory.filter(school =>
      normalize(school.cidade) === normalize(city) && school.estado === state) : [];
    return inCity.length === 1
      ? schoolRouteMessage(inCity[0], 'Unidade encontrada no município informado', originText, sharedPoint, routesKey)
      : null;
  }

  return async function schoolUniform({ step, body, request, location }) {
    if (step === addressStep || body === 'school-family' || familyPattern.test(request)) {
      const result = await locateSchool(body, location);
      if (result) return { step: 0, message: step === addressStep ? result : familyPolicy + '\n\n' + result };
      if (step !== addressStep) return { step: addressStep, message: familyPolicy + '\n\n' + askAddress };
      return { step: addressStep, message: 'Ainda não consegui localizar uma unidade próxima. Envie o CEP ou compartilhe sua localização pelo WhatsApp.\n\nVocê também pode consultar o localizador oficial:\n' + schoolFinder };
    }

    if (cnpjPattern.test(body)) return { step: 0, contact: true };
    if (step === cnpjStep && /\d/.test(body)) {
      return { step: cnpjStep, message: 'Esse CNPJ parece inválido. Pode conferir e enviar novamente?' };
    }

    if (step === cnpjStep || body === 'school-institution' || institutionPattern.test(request) || /\bcnpj\b/.test(request)) {
      return { step: cnpjStep, message: askCnpj };
    }
    return {
      step: profileStep,
      message: schoolProfilePrompt,
      buttons: buyerButtons,
    };
  };
}
