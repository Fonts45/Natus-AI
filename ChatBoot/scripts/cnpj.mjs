const cnpjPattern = /(?<![\p{L}\p{N}])(?:\d{14}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})(?![\p{L}\p{N}])/u;

export const hasNumericCnpj = value => cnpjPattern.test(value);
export const getNumericCnpj = value => cnpjPattern.exec(value)?.[0].replace(/\D/g, '') ?? null;

export function validCnpj(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim().toUpperCase();
  if (!/^(?:[A-Z0-9]{12}\d{2}|[A-Z0-9]{2}\.[A-Z0-9]{3}\.[A-Z0-9]{3}\/[A-Z0-9]{4}-\d{2})$/.test(value)) return null;
  const cnpj = value.replace(/[./-]/g, '');
  if (/^(\d)\1{13}$/.test(cnpj)) return null;
  const digit = base => {
    const sum = [...base].reverse().reduce((total, character, index) =>
      total + (character.charCodeAt(0) - 48) * (index % 8 + 2), 0);
    return String(sum % 11 < 2 ? 0 : 11 - sum % 11);
  };
  const base = cnpj.slice(0, 12);
  const first = digit(base);
  return cnpj.slice(12) === first + digit(base + first) ? cnpj : null;
}

export const formatCnpj = cnpj => cnpj.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
