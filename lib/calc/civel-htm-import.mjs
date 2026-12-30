import { parseDec, toFixedString } from './decimal.mjs';
import { plural } from '../plural.mjs';
import { partsFromIso } from './calendar.mjs';
import { extractLegacyHtmTables, createDroppedHtmReport, rebuildSafeHtm } from './legacy-htm.mjs';

// Planilhas legadas reais têm poucas centenas de KB.
export const MAX_HTM_CARACTERES = 1_000_000;

export class HtmImportCivelError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HtmImportCivelError';
  }
}

function normalizeBrDateToIso(text) {
  const m = /\b(\d{2})\/(\d{2})\/(\d{4})\b/.exec(text);
  if (!m) return null;
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  try {
    partsFromIso(iso);
    return iso;
  } catch {
    return null;
  }
}

function extractMoneyCandidate(text) {
  // Quantidade de dígitos limitada e início fora de outro número: sem isso, uma
  // sequência longa de dígitos faz a expressão recomeçar a cada posição.
  const m = /(?<!\d)(?<!\d\.)(\d{1,3}(?:\.\d{3}){1,4},\d{2}|\d{1,12},\d{2})/.exec(text);
  if (!m) return null;
  try {
    const normalized = m[1].replace(/\./g, '').replace(',', '.');
    const dec = parseDec(normalized);
    const absDec = dec < 0n ? -dec : dec;
    if (absDec <= 0n) return null;
    return toFixedString(absDec, 2);
  } catch {
    return null;
  }
}

/** O HTML reparado leva só texto e tabelas: o que ficou de fora precisa ser conferido no original. */
function avisosDeConteudoDescartado({ fields, selects, images, samples }) {
  const avisos = [];
  if (fields > 0) {
    const exemplos = samples.length ? ` (${samples.map(valor => `"${valor}"`).join(', ')}${fields > samples.length ? ' e outros' : ''})` : '';
    avisos.push(`${fields} ${plural(fields, 'campo de formulário preenchido ficou', 'campos de formulário preenchidos ficaram')} fora da leitura e do HTML reparado${exemplos}. Confira no arquivo original e digite o que faltar.`);
  }
  if (selects > 0) {
    avisos.push(`${selects} ${plural(selects, 'lista de opções virou', 'listas de opções viraram')} texto corrido no HTML reparado. Confira no arquivo original qual opção estava marcada.`);
  }
  if (images > 0) {
    avisos.push(`${images} ${plural(images, 'imagem ou objeto incorporado ficou', 'imagens ou objetos incorporados ficaram')} fora do HTML reparado. Confira no arquivo original se há valores ali.`);
  }
  return avisos;
}

/**
 * Audita e repara arquivos .htm/.html salvos de planilhas legadas (incluindo links
 * http:// quebrados em arquivos anteriores a 01/06/2023) e extrai itens tabulares
 * com data e valor para reimportação limpa na planilha cível do ATRIUM.
 */
export function auditLegacyHtmSheet(rawHtml) {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
    throw new HtmImportCivelError('Informe o conteúdo HTML da planilha para análise.');
  }
  if (rawHtml.length > MAX_HTM_CARACTERES) {
    throw Object.assign(
      new HtmImportCivelError('O arquivo .HTM excede o limite de 1 MB. Salve somente a planilha de cálculo e envie novamente.'),
      { statusCode: 413 }
    );
  }
  const avisos = [];
  const httpMatches = rawHtml.match(/http:\/\//gi) || [];
  const detectedHttpLegacyUrls = httpMatches.length;
  const affectedByPre2023SslBug = detectedHttpLegacyUrls > 0;

  if (affectedByPre2023SslBug) {
    avisos.push(
      `Detectadas ${detectedHttpLegacyUrls} ${plural(detectedHttpLegacyUrls, 'referência', 'referências')} "http://" legadas (arquivos salvos antes de 01/06/2023). O HTML reparado converte automaticamente para "https://".`
    );
  }

  const charsetMatch = /charset=([a-zA-Z0-9_-]{1,40})/i.exec(rawHtml);
  const detectedCharsetHint = charsetMatch ? charsetMatch[1].toLowerCase() : null;
  if (rawHtml.includes('Ã¡') || rawHtml.includes('Ã§') || rawHtml.includes('Ã©')) {
    avisos.push('Possível divergência de acentuação (UTF-8 vs ISO-8859-1) detectada; confira as descrições antes de usar.');
  }

  const { title, rows } = extractLegacyHtmTables(rawHtml);
  const pageTitle = title ?? 'Planilha importada';

  const summaryRows = [];
  const extractedItems = [];
  for (const cells of rows) {
    if (cells.length === 2 && cells[0].length <= 80 && cells[1].length <= 80) {
      summaryRows.push({ rotulo: cells[0], valor: cells[1] });
    }

    if (cells.length >= 3) {
      const joined = cells.join(' | ');
      const isoDate = normalizeBrDateToIso(joined);
      const amount = extractMoneyCandidate(joined);
      if (isoDate && amount) {
        const isTotalLine = /\b(total|subtotal|consolidado|l[ií]quido)\b/i.test(cells[0]);
        if (!isTotalLine) {
          const isCusta = /custa|despesa/i.test(joined);
          const isAmort = /amortiza|pagamento|abati|cr[eé]dito|desconto/i.test(joined);
          const descricao = cells.find(c => !normalizeBrDateToIso(c) && !extractMoneyCandidate(c))
            || `Parcela ${extractedItems.length + 1}`;
          extractedItems.push({
            id: `htm-${extractedItems.length + 1}`,
            especie: isCusta ? 'custas' : isAmort ? 'amortizacao' : 'debito',
            descricao: descricao.slice(0, 120),
            data: isoDate,
            valor: amount,
            jurosDe: isoDate
          });
        }
      }
    }
  }

  if (extractedItems.length === 0) {
    avisos.push('Nenhuma linha de parcela com Data (DD/MM/AAAA) e Valor (0,00) reconhecida automaticamente nas tabelas deste HTML.');
  }

  const upgradedHtml = affectedByPre2023SslBug ? rawHtml.replace(/http:\/\//gi, 'https://') : rawHtml;
  const dropped = createDroppedHtmReport();
  const repairedHtml = rebuildSafeHtm(upgradedHtml, dropped);
  avisos.push(...avisosDeConteudoDescartado(dropped));

  return {
    modalidade: 'auditoria_htm',
    pageTitle,
    detectedCharsetHint,
    detectedHttpLegacyUrls,
    affectedByPre2023SslBug,
    summaryRows: summaryRows.slice(0, 25),
    extractedItems,
    avisos,
    repairedHtml
  };
}
