import { requisitionGross, successFees } from './plan-access.js?v=3.6.1-r42c.1';

export const reais = value => `R$ ${Number(value).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Percentual como a pessoa o lê, com vírgula: `12,5%`. */
export const percent = value => `${String(value).replace('.', ',')}%`;

/** Em aviso na tela, o "R$" não se separa do número na quebra de linha. */
export const keepAmountsTogether = text => text.replaceAll('R$ ', 'R$\u00a0');

/**
 * As partes que o honorário misto soma, como a pessoa as lê: `R$ 1.200,00`, `R$ 800,00 de mensalidade` e
 * `30% de R$ 10.000,00`. O formulário do processo e o gerador de documentos as mostram, para que um êxito guardado no
 * campo da parte fixa não seja somado duas vezes sem ninguém ver. `success` é a parte do êxito; o contrato, que não depende
 * da requisição, tem a sua.
 */
export function mixedFeeParts(process, success = successFees(process) ? `${percent(Number(process.feePercentage))} de ${reais(requisitionGross(process))}` : '') {
  const [amount, monthly] = [Number(process?.feeAmount), Number(process?.feeMonthly)];
  return [
    amount > 0 ? reais(amount) : '',
    monthly > 0 ? `${reais(monthly)} de mensalidade` : '',
    success
  ].filter(Boolean);
}
