import { expectedFees, requisitionGross, requisitionValueUnconfirmed, successFees } from './plan-access.js?v=3.6.1-r42c.1';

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

/**
 * O que fazer quando a parte fixa do misto é o próprio êxito. O formulário do processo e os dois documentos dão o mesmo
 * conselho. Sem mensalidade, o processo é de êxito: apagar o valor deixaria lacuna no contrato e, sem requisição, levaria o
 * previsto a zero. Com ela, o processo continua misto, e só o valor sai.
 */
export const doubleCountAdvice = process => (Number(process?.feeMonthly) > 0 ? 'apague esse valor no processo' : 'mude o tipo do processo para Êxito');

/**
 * O processo já tinha honorários previstos, e o percentual sobre a requisição passa a valer no lugar deles. `before` é o
 * processo gravado; `after`, como ficaria ao salvar. É o mesmo aviso do lançamento de requisição no Financeiro
 * (`requisitionPrevailsHint`), que não importa este módulo; um teste compara os dois textos.
 */
export function requisitionPrevailsNotice(before, after) {
  const [planned, success] = [expectedFees(before), successFees(after)];
  const parcels = Array.isArray(before?.feeInstallments) && before.feeInstallments.length > 0;
  if (parcels || !planned || successFees(before) || !success || success === planned || expectedFees(after) !== success) return '';
  const stored = expectedFees({ feeType: 'fixo', feeAmount: before.feeAmount }) === planned ? 'o êxito gravado' : 'a mensalidade';
  const unconfirmed = requisitionValueUnconfirmed(after) ? ' O valor da requisição pode ser o da causa: confirme-o.' : '';
  return `O previsto passa a ser ${percent(Number(after.feePercentage))} da requisição: ${reais(success)}, e não ${stored} de ${reais(planned)}.${unconfirmed}`;
}
