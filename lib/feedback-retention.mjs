/**
 * Registro local de feedback: quando o limite estoura, sai o mais antigo de quem mais enviou.
 * Assim uma pessoa que envia em sequência só apaga os próprios registros, nunca os dos colegas.
 */
export const MAX_FEEDBACK_ENTRIES = 100;

export function retainFeedbackEntries(entries, max = MAX_FEEDBACK_ENTRIES) {
  const kept = [...(Array.isArray(entries) ? entries : [])];
  while (kept.length > max) {
    const counts = new Map();
    for (const entry of kept) counts.set(entry?.user, (counts.get(entry?.user) || 0) + 1);
    const most = Math.max(...counts.values());
    // A lista vai do mais novo ao mais antigo: procura do fim quem está no topo da contagem.
    const index = kept.findLastIndex(entry => counts.get(entry?.user) === most);
    kept.splice(index, 1);
  }
  return kept;
}
