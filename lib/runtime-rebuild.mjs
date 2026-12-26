/**
 * Recriação dos dados derivados (runtime) a partir do acervo.
 *
 * O runtime recebe coletas que podem ainda não estar no acervo. Por isso a recriação nunca começa
 * do vazio: o que falta no acervo é gravado nele antes, e o que só existe no runtime continua lá.
 */
const CONSOLIDATED = ['intimations', 'processes', 'contacts'];
const list = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);

function identities(kind, record) {
  const keys = [record.id, record.externalId].filter(Boolean).map(value => `id:${value}`);
  if (kind === 'processes') {
    const cnj = String(record.number || '').replace(/\D/g, '');
    if (cnj) keys.push(`cnj:${cnj}`);
  }
  return keys;
}

const current = record => !record.deletedAt && !record.mergedInto && !record.absorbedInto && !record.captureSuppressed;

export function runtimeFromAcervo(state, runtime) {
  const next = { ...runtime };
  for (const kind of CONSOLIDATED) {
    const stored = list(state?.[kind]);
    const known = new Set(stored.flatMap(record => identities(kind, record)));
    const onlyInRuntime = list(runtime?.[kind]).filter(record => !identities(kind, record).some(key => known.has(key)));
    next[kind] = [...onlyInRuntime, ...stored.filter(current)];
  }
  return next;
}

/** Mesmo conteúdo a consolidar? Uma coleta pode gravar entre a leitura e a recriação. */
export function sameCollected(left, right) {
  return CONSOLIDATED.every(kind => JSON.stringify(list(left?.[kind])) === JSON.stringify(list(right?.[kind])));
}

/** Processos e contatos que saíram do acervo nesta gravação e não continuam nele com outro id. */
export function removedFromAcervo(previous, next) {
  const removed = new Map();
  for (const kind of ['processes', 'contacts']) {
    const kept = new Set(list(next?.[kind]).flatMap(record => identities(kind, record)));
    const keys = list(previous?.[kind]).map(record => identities(kind, record))
      .filter(record => record.length && !record.some(key => kept.has(key))).flat();
    if (keys.length) removed.set(kind, new Set(keys));
  }
  return removed;
}

/** O que a pessoa retirou do acervo sai também da cópia derivada, senão a recriação o traria de volta. */
export function withoutRemoved(runtime, removed) {
  const next = { ...runtime };
  for (const [kind, keys] of removed) {
    next[kind] = list(runtime?.[kind]).filter(record => !identities(kind, record).some(key => keys.has(key)));
  }
  return next;
}

/** Registros do runtime que não estavam no acervo antes de consolidar e passaram a estar. */
function storedNow(collections, before, after) {
  return CONSOLIDATED.flatMap(kind => {
    const known = state => new Set(list(state?.[kind]).flatMap(record => identities(kind, record)));
    const [old, current] = [known(before), known(after)];
    return list(collections[kind])
      .map(record => identities(kind, record))
      .filter(keys => keys.some(key => current.has(key)) && !keys.some(key => old.has(key)))
      .map(keys => `${kind}:${keys[0]}`);
  });
}

/**
 * `deps`: readEnvelope, readRuntime, consolidate(coleções), mutateRuntime e withoutSuppressed(processos, estado).
 * Falha em qualquer etapa é lançada antes de o runtime mudar. Quando uma tentativa anterior já guardou
 * coletas no acervo, o erro informa quantas em `consolidated`.
 */
export async function rebuildRuntime({ readEnvelope, readRuntime, consolidate, mutateRuntime, withoutSuppressed }) {
  const stored = new Set();
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const envelope = await readEnvelope();
      const runtime = await readRuntime();
      if (!envelope?.state) {
        if (envelope?.status) {
          throw Object.assign(new Error('O acervo está em modo de recuperação. Restaure uma cópia de segurança antes de recriar os dados derivados.'), { statusCode: 423 });
        }
        // Instalação sem acervo gravado: não há de onde recriar, então o que foi coletado permanece.
        await mutateRuntime(latest => latest);
        return { consolidated: 0, kept: CONSOLIDATED.reduce((sum, kind) => sum + list(runtime[kind]).length, 0) };
      }
      const collections = { intimations: runtime.intimations, processes: withoutSuppressed(runtime.processes, envelope.state, runtime.intimations), contacts: runtime.contacts };
      await consolidate(collections);
      const { state } = await readEnvelope();
      for (const key of storedNow(collections, envelope.state, state)) stored.add(key);
      let rebuilt = false;
      await mutateRuntime(latest => {
        if (!sameCollected(latest, runtime)) return latest;
        rebuilt = true;
        const next = runtimeFromAcervo(state, latest);
        return { ...next, processes: withoutSuppressed(next.processes, state, next.intimations) };
      });
      if (rebuilt) return { consolidated: stored.size, kept: 0 };
    }
    throw Object.assign(new Error('Uma coleta está gravando agora. Aguarde terminar e tente de novo.'), { statusCode: 409 });
  } catch (error) {
    error.consolidated = stored.size;
    // Falha técnica sem situação própria segue como está; a mensagem dela não é mostrada.
    if (error.statusCode) {
      error.message += stored.size
        ? ` Os dados derivados não mudaram; ${stored.size} ${stored.size === 1 ? 'registro coletado já foi guardado' : 'registros coletados já foram guardados'} no acervo.`
        : ' Nada foi alterado.';
    }
    throw error;
  }
}
