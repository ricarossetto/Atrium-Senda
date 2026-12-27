/**
 * Honorários nas suítes das rodadas 42E e 42F, sem navegador: o lançamento como a pessoa o digita no Financeiro, o gerador de
 * documentos com o processo escolhido e o formulário do processo no servidor de teste.
 */
import assert from 'node:assert/strict';

import { createDocumentsFeature } from '../js/features/documents.js';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';
import { processForm } from './r41o-form.mjs';
import { financialEntry } from './r42a-financial.mjs';

/** "Novo lançamento" com o que a pessoa digita. */
export function launch(process, type, gross, percentage = '', store = null) {
  const entry = financialEntry(process, store);
  entry.fields.financialEntryBackdrop = { classList: { add() {}, remove() {}, contains: () => false }, addEventListener() {} };
  entry.feature.openEntryModal();
  entry.type({ finTypeSelect: type, finProcessSelect: 'p1', finGrossInput: gross, ...(percentage === '' ? {} : { finFeePctInput: percentage }) });
  return entry;
}
/** O que a pessoa lê no lançamento: o texto de apoio do percentual e, desde a 42I, o aviso em destaque junto da prévia. */
export const hint = ({ fields }) => [fields.finFeePctHint.textContent, fields.finEntryNotice.hidden ? '' : fields.finEntryNotice.textContent].filter(Boolean).join(' ');

/** O gerador de documentos com estes processos. `choose` troca o modelo e o processo, como a pessoa faria, e diz o que está à vista. */
export function documentGenerator(...processes) {
  const elements = Object.fromEntries(['docGenContactSelect', 'docGenProcessSelect', 'docGenPreviewText', 'docGenNotice', 'docGenTypeSelect'].map(id => [id, { value: '', textContent: '', hidden: true }]));
  const feature = createDocumentsFeature({ store: { state: { contacts: [], processes, settings: {}, terms: [] } }, documentRef: { getElementById: id => elements[id] || null }, windowRef: {}, showToast() {} });
  return {
    elements,
    choose(type, id = processes[0]?.id ?? '') {
      elements.docGenTypeSelect.value = type;
      elements.docGenProcessSelect.value = id;
      const generated = feature.updatePreview();
      return { generated, text: elements.docGenPreviewText.value, notice: elements.docGenNotice.hidden ? '' : elements.docGenNotice.textContent.replaceAll('\u00a0', ' ') };
    }
  };
}

/** O documento de um processo: o texto e o aviso ao lado dele. */
export function generate(process, type = 'prestacao_contas_rpv') {
  const generator = documentGenerator(...(process ? [process] : []));
  const shown = generator.choose(type);
  assert.equal(shown.generated, true);
  return { ...generator, ...shown };
}
/** Linhas 1 a 3 da prestação de contas: bruto, honorários e líquido. */
export const receipt = process => [...generate(process).text.matchAll(/^\d\. .*?\.{2,} (.*)$/gm)].map(([, value]) => value);

/** Abre o formulário do processo no servidor de teste. `open` grava antes o processo pedido. */
export const withForm = run => scenario(async ({ context, people, read, write }) => {
  const tab = () => openTab(people.titular, context.url);
  await run({
    read, write, tab,
    open: async process => {
      await write({ processes: [process] });
      return processForm(await tab(), read).open('p1');
    }
  });
}, ['gestor'], { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
