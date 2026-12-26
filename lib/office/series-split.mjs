/**
 * "Esta e as seguintes" encerra a série na véspera e cria outra (`applyRecurrenceEdit`, `js/core/recurrence.js`). São
 * dois registros, e uma regra pode recusar só um deles: o encerramento gravado sozinho apagaria as ocorrências futuras
 * da agenda de todos, e a série nova gravada sozinha as mostraria em dobro. Por isso a divisão vale inteira ou não vale.
 */
import { collectionKey } from '../../js/core/office-scope.js';
import { officeFirstById, officialFinder } from './same-record.mjs';

const clean = value => String(value ?? '').trim();
const list = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : []);
const exceptionOf = item => clean(item?.recurrence?.exceptionOf);
const isSeries = item => Boolean(item?.recurrence?.rule) && !exceptionOf(item);

/** Séries novas que a tela enviou, com a série de onde cada uma saiu. Lido antes de qualquer regra. */
export function submittedSeries(submitted, current) {
  const stored = new Set(list(current?.agenda).map(item => clean(item.id)));
  return new Map(list(submitted?.agenda).filter(item => isSeries(item) && clean(item.id) && !stored.has(clean(item.id)))
    .map(item => [clean(item.id), clean(item.recurrence.splitFrom)]));
}

/** A série gravada passou a terminar antes? Só a divisão faz isso; a mudança de data desloca também o início. */
function wasShortened(official, item) {
  const [before, after] = [clean(official.recurrence?.rule?.until), clean(item.recurrence?.rule?.until)];
  return isSeries(official) && isSeries(item) && clean(official.recurrence.startDate) === clean(item.recurrence.startDate)
    && Boolean(after) && after !== before && (!before || after < before);
}

/** A série que a divisão encerraria continua como estava gravada, ou sem fim: ela e a nova mostrariam os mesmos dias. */
function stillRuns(official, item) {
  if (!isSeries(official) || !isSeries(item)) return false;
  const rhythm = ({ recurrence: { rule, startDate } }) => JSON.stringify([rule.frequency, rule.interval, rule.until, rule.count, startDate].map(clean));
  return !clean(item.recurrence.rule.until) || rhythm(official) === rhythm(item);
}

/**
 * Desfaz a divisão cuja série nova não entrou, cuja série antiga não ficou encerrada, ou que tiraria da equipe uma
 * série do escritório ao ligá-la a um processo particular: a série antiga e as ocorrências que passariam para a nova
 * voltam à versão gravada, e as divisões seguidas no mesmo envio são desfeitas juntas. Altera `next.agenda` e devolve
 * os ids devolvidos.
 */
export function undoIncompleteSplits(current, next, series) {
  if (!series?.size || !Array.isArray(next?.agenda) || !Array.isArray(current?.agenda)) return [];
  const officialOf = officialFinder(current.agenda);
  const kept = officeFirstById(next.agenda);
  const hidesFromOffice = id => {
    const origin = kept.get(series.get(id));
    return Boolean(origin) && collectionKey(origin) === 'office' && collectionKey(kept.get(id)) !== 'office';
  };
  const stored = officeFirstById(current.agenda);
  const doublesOrigin = id => stillRuns(stored.get(series.get(id)), kept.get(series.get(id)));
  const undone = new Set([...series.keys()].filter(id => !kept.has(id) || hidesFromOffice(id) || doublesOrigin(id)));
  if (!undone.size) return [];
  // A aba aberta antes da atualização não diz de onde a série saiu: vale a que foi encerrada sem outra explicação.
  if ([...undone].some(id => !series.get(id))) {
    const explained = new Set(series.values());
    for (const item of list(next.agenda)) {
      const official = officialOf(item);
      if (official && wasShortened(official, item) && !explained.has(clean(item.id))) undone.add(clean(item.id));
    }
  }
  // Divisões ligadas entre si caem juntas, para os dois lados: a origem e as que saíram dela.
  const linked = new Map();
  const link = (from, to) => (linked.get(from) || linked.set(from, []).get(from)).push(to);
  for (const [id, origin] of series) if (origin) { link(id, origin); link(origin, id); }
  // O conjunto cresce durante o percurso, e o `for` alcança também o que entra.
  for (const id of undone) for (const other of linked.get(id) || []) undone.add(other);
  const restored = [];
  next.agenda = next.agenda.flatMap(item => {
    if (!item || typeof item !== 'object') return [item];
    const official = officialOf(item);
    const from = exceptionOf(item);
    if (!official) return [clean(item.id), from].some(id => series.has(id) && undone.has(id)) ? [] : [item];
    const changed = JSON.stringify(item.recurrence) !== JSON.stringify(official.recurrence);
    if (!changed || !(undone.has(clean(item.id)) || (from !== exceptionOf(official) && undone.has(from)))) return [item];
    restored.push(clean(official.id));
    return [structuredClone(official)];
  });
  return restored;
}
