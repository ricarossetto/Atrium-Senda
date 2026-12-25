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

/**
 * `deps`: readEnvelope, readRuntime, consolidate(coleções), mutateRuntime e withoutSuppressed(processos, estado).
 * Falha em qualquer etapa é lançada antes de o runtime mudar.
 */
export async function rebuildRuntime({ readEnvelope, readRuntime, consolidate, mutateRuntime, withoutSuppressed }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const envelope = await readEnvelope();
    const runtime = await readRuntime();
    if (!envelope?.state) {
      if (envelope?.status) {
        throw Object.assign(new Error('O acervo está em modo de recuperação. Restaure uma cópia de segurança antes de recriar os dados derivados. Nada foi alterado.'), { statusCode: 423 });
      }
      // Instalação sem acervo gravado: não há de onde recriar, então o que foi coletado permanece.
      await mutateRuntime(latest => latest);
      return { consolidated: 0, kept: CONSOLIDATED.reduce((sum, kind) => sum + list(runtime[kind]).length, 0) };
    }
    const count = state => CONSOLIDATED.reduce((sum, kind) => sum + list(state?.[kind]).length, 0);
    const before = count(envelope.state);
    await consolidate({ intimations: runtime.intimations, processes: withoutSuppressed(runtime.processes, envelope.state), contacts: runtime.contacts });
    const { state } = await readEnvelope();
    let rebuilt = false;
    await mutateRuntime(latest => {
      if (!sameCollected(latest, runtime)) return latest;
      rebuilt = true;
      const next = runtimeFromAcervo(state, latest);
      return { ...next, processes: withoutSuppressed(next.processes, state) };
    });
    if (rebuilt) return { consolidated: Math.max(0, count(state) - before), kept: 0 };
  }
  throw Object.assign(new Error('Uma coleta está gravando agora. Aguarde terminar e tente de novo. Nada foi alterado.'), { statusCode: 409 });
}
