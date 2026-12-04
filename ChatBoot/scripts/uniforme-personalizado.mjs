export const defaultCustomMinimum = 100;
const quantityStep = 1;
const minimumStep = 2;
const minimumChoicePattern = /^custom-minimum-(?:yes(?::[1-9]\d{0,5})?|no)$/;
const minimumQuestion = /\b(?:quantidade minima|pedido minimo|minimo de pecas)\b/;

export const customQuantityPrompt = 'Quantas peças você gostaria de produzir?';
export const isCustomMinimumChoice = id => minimumChoicePattern.test(id);

const values = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9,
  dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16,
  dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20, trinta: 30, quarenta: 40,
  cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80, noventa: 90,
  cem: 100, cento: 100, duzentos: 200, duzentas: 200, trezentos: 300, trezentas: 300,
  quatrocentos: 400, quatrocentas: 400, quinhentos: 500, quinhentas: 500, seiscentos: 600,
  seiscentas: 600, setecentos: 700, setecentas: 700, oitocentos: 800, oitocentas: 800,
  novecentos: 900, novecentas: 900, mil: 1000,
};

const word = '(?:' + Object.keys(values).join('|') + ')';
const count = String.raw`(?:\d{1,3}(?:\.\d{3})+|\d+|` + word + '(?:\\s+e\\s+' + word + '){0,2})';
const bareQuantity = new RegExp('^(?:(?:quero|preciso de|seriam?|gostaria de|cerca de|aproximadamente|uns|umas|sim,?)\\s+)?(' + count + ')(?:,?\\s+por favor)?[.!]?$');
const withUnit = new RegExp(String.raw`(?<![\w.,+-])(` + count +
  String.raw`)(?![\w.,])\s+(?:pecas?|unidades?|itens?|uniformes?|camis(?:a|eta)s?|polos?|jalecos?|moletons?|conjuntos?|bermudas?|calcas?|jaquetas?|aventais?|bones?|brindes?)\b`, 'g');

function requestedQuantity(body) {
  const input = body.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
  if (/\b(?:entre|a partir de|menos de|mais de)\b|\d\s*(?:a|ou|e|ate|-)\s*\d/.test(input)) return null;
  const matches = [...input.matchAll(withUnit)];
  const quantity = matches.length === 1 ? matches[0][1] : bareQuantity.exec(input)?.[1];
  if (!quantity) return null;
  if (/^\d/.test(quantity)) {
    const numeric = Number(quantity.replace(/\./g, ''));
    return Number.isSafeInteger(numeric) ? numeric : null;
  }

  const parts = quantity.split(/\s+e\s+/).map(part => values[part]);
  const scales = parts.map(part => Math.floor(Math.log10(part)));
  if (scales.some((scale, index) => index > 0 && scale >= scales[index - 1])) return null;
  return parts.reduce((sum, part) => sum + part, 0);
}

export function customOrder({ step, body, request, minimumChoice, minimum = defaultCustomMinimum,
  offeredMinimum = null, quantityPrompt = customQuantityPrompt, closing = 'Estamos a disposição!!' }) {
  const proposeMinimum = () => ({
    step: minimumStep,
    minimumOffer: minimum,
    message: 'Nossa quantidade mínima é de ' + minimum + ' peças. Você gostaria de seguir com ' + minimum + ' peças?',
    buttons: [
      { id: 'custom-minimum-yes:' + minimum, title: 'Sim' },
      { id: 'custom-minimum-no', title: 'Não' },
    ],
  });
  if (minimumChoice) {
    if (body === 'custom-minimum-no') return { step: 0, message: closing };
    const accepted = Number(body.split(':')[1] ?? defaultCustomMinimum);
    return accepted >= minimum ? { step: 0, contact: true } : proposeMinimum();
  }
  if (step !== minimumStep && minimumQuestion.test(request)) {
    return { step: quantityStep, message: 'Nossa quantidade mínima é de ' + minimum + ' peças.\n\n' + quantityPrompt };
  }
  if (!step) return { step: quantityStep, message: quantityPrompt };

  const quantity = requestedQuantity(body);
  if (quantity !== null && quantity >= minimum) return { step: 0, contact: true };
  if (quantity !== null) return proposeMinimum();

  if (step === minimumStep) {
    if (/^(?:sim\b|claro\b|pode (?:seguir|prosseguir|continuar)\b|quero (?:seguir|prosseguir|continuar)\b)/.test(request) &&
        !/\d|\b(?:nao|mas|menos|entre)\b/.test(request)) {
      return (offeredMinimum ?? defaultCustomMinimum) >= minimum ? { step: 0, contact: true } : proposeMinimum();
    }
    if (/^(?:nao\b|prefiro nao\b|negativo\b)/.test(request)) {
      return { step: 0, message: closing };
    }
    return proposeMinimum();
  }
  return { step: quantityStep, message: 'Qual é o total de peças que você gostaria de produzir?' };
}
