/**
 * Recriação dos dados derivados (runtime) a partir do acervo.
 *
 * O runtime recebe coletas que podem ainda não estar no acervo. Por isso a recriação nunca começa
 * do vazio: o que falta no acervo é gravado nele antes, e o que só existe no runtime continua lá.
 */
import { applyMonitoringScopes } from './office/monitoring-scope.mjs';
import { recordKey } from './office/same-record.mjs';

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

/**
 * Identidades com o acervo de cada registro: o mesmo número pode ser particular de uma pessoa e, ao mesmo
 * tempo, do escritório. O escopo é o que a leitura do estado daria, e é usado só para comparar.
 */
function scopedIdentities(state, runtime) {
  const joined = kind => [...list(state?.[kind]), ...list(runtime?.[kind])];
  const resolved = applyMonitoringScopes({ terms: state?.terms, intimations: joined('intimations'), processes: joined('processes'), contacts: joined('contacts') });
  const collectionOf = record => (record.scope === 'private' ? `private:${record.privateOwnerUserId || ''}` : 'office');
  const keysOf = kind => resolved[kind].map(record => identities(kind, record).map(key => `${key}|${collectionOf(record)}`));
  return Object.fromEntries(['processes', 'contacts'].map(kind => {
    const keys = keysOf(kind);
    const stored = list(state?.[kind]).length;
    return [kind, { stored: keys.slice(0, stored), runtime: keys.slice(stored) }];
  }));
}

const current = record => !record.deletedAt && !record.mergedInto && !record.absorbedInto && !record.captureSuppressed;

export function runtimeFromAcervo(state, runtime) {
  const next = { ...runtime };
  const scoped = scopedIdentities(state, runtime);
  for (const kind of CONSOLIDATED) {
    const stored = list(state?.[kind]);
    // O particular de alguém no acervo não substitui o processo do escritório com o mesmo número.
    const keys = kind === 'processes' ? scoped.processes : { stored: stored.map(record => identities(kind, record)), runtime: list(runtime?.[kind]).map(record => identities(kind, record)) };
    const known = new Set(keys.stored.flat());
    const onlyInRuntime = list(runtime?.[kind]).filter((_, index) => !keys.runtime[index].some(key => known.has(key)));
    next[kind] = [...onlyInRuntime, ...stored.filter(current)];
  }
  return next;
}

/** Mesmo conteúdo a consolidar? Uma coleta pode gravar entre a leitura e a recriação. */
export function sameCollected(left, right) {
  return CONSOLIDATED.every(kind => JSON.stringify(list(left?.[kind])) === JSON.stringify(list(right?.[kind])));
}

/** Processos e contatos que saíram do acervo nesta gravação e não continuam nele com outro id, por acervo. */
export function removedFromAcervo(previous, next) {
  const removed = new Map();
  const left = ['processes', 'contacts'].filter(kind => {
    const kept = new Set(list(next?.[kind]).map(recordKey));
    return list(previous?.[kind]).some(record => !kept.has(recordKey(record)));
  });
  if (!left.length) return removed;
  const [before, after] = [scopedIdentities(previous), scopedIdentities(next)];
  for (const kind of left) {
    const kept = new Set(after[kind].stored.flat());
    const keys = before[kind].stored.filter(record => record.length && !record.some(key => kept.has(key))).flat();
    if (keys.length) removed.set(kind, new Set(keys));
  }
  return removed;
}

/**
 * O que a pessoa retirou do acervo sai também da cópia derivada, senão a recriação o traria de volta.
 * Só sai a cópia do mesmo acervo: excluir o processo particular não retira o do escritório que ainda
 * não chegou ao acervo. `previous` é o acervo antes da gravação, que diz de quem é cada cópia.
 */
export function withoutRemoved(runtime, removed, previous = null) {
  const next = { ...runtime };
  const scoped = scopedIdentities(previous, runtime);
  for (const [kind, keys] of removed) {
    next[kind] = list(runtime?.[kind]).filter((_, index) => !scoped[kind].runtime[index].some(key => keys.has(key)));
  }
  return next;
}

/**
 * Registros coletados que não estavam no acervo antes de uma gravação e passaram a estar com ela. Processo
 * é comparado como na fusão da coleta (número e dono gravado): o particular de alguém não é o do escritório.
 */
export function storedNow(collections, before, after) {
  const keysOf = (kind, record) => {
    const keys = identities(kind, record);
    const number = kind === 'processes' && keys.find(key => key.startsWith('cnj:'));
    return number ? [`${number}|${record.scope === 'private' ? record.privateOwnerUserId || record.ownerUserId || '' : ''}`] : keys;
  };
  return CONSOLIDATED.flatMap(kind => {
    const known = state => new Set(list(state?.[kind]).flatMap(record => keysOf(kind, record)));
    const [old, current] = [known(before), known(after)];
    return [...new Set(list(collections[kind])
      .map(record => keysOf(kind, record))
      .filter(keys => keys.some(key => current.has(key)) && !keys.some(key => old.has(key)))
      .map(keys => `${kind}:${keys[0]}`))];
  });
}

/**
 * `deps`: readEnvelope, readRuntime, consolidate(coleções), mutateRuntime e withoutSuppressed(processos, estado, publicações).
 * `consolidate` devolve em `stored` o que a própria gravação acrescentou. Sem isso, a conta compara o acervo
 * antes e depois, e outra recriação ou coleta que grave no mesmo intervalo entra nela.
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
      const outcome = await consolidate(collections);
      const { state } = await readEnvelope();
      for (const key of outcome?.stored || storedNow(collections, envelope.state, state)) stored.add(key);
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
