const cnpjPattern = /(?<![\p{L}\p{N}])(?:\d{14}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})(?![\p{L}\p{N}])/u;

export const hasNumericCnpj = value => cnpjPattern.test(value);
