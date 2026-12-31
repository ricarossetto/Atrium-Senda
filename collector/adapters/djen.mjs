import { mergeExternalContacts, mergeExternalProcesses } from './datajud.mjs';
import { derivePublicationDate } from '../../lib/core/business-days.mjs';
import { todayIsoInSaoPaulo } from '../../lib/core/strict-date.mjs';

import { readResponseJsonWithLimit, DEFAULT_MAX_HTTP_BODY_BYTES } from '../../lib/core/http-body-limit.mjs';
import { normalizeBounded } from '../../lib/bounded-normalize.mjs';

const DEFAULT_ENDPOINT = 'https://comunicaapi.pje.jus.br/api/v1/comunicacao';

export async function collectDjen(portal, config, target, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleep || (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  const processQuery = String(portal.numeroProcesso || (String(config.monitoredTerm?.type || '').toLowerCase() === 'process' ? config.monitoredTerm?.processNumber : '') || '').replace(/\D/g, '');
  const registration = config.monitoredTerm?.registration || '';
  const uf = String(portal.ufOab || config.monitoredTerm?.oabUf || registration.match(/OAB\s*[\/\-]?\s*([A-Z]{2})/i)?.[1] || '').toUpperCase();
  const rawNumber = String(portal.numeroOab || config.monitoredTerm?.oabNumber || registration).replace(/\D/g, '');
  if (processQuery) {
    if (processQuery.length !== 20) throw new Error('O número do processo monitorado no DJEN é inválido.');
  } else if (!rawNumber || !/^[A-Z]{2}$/.test(uf)) throw new Error('O número ou a UF da OAB do monitoramento DJEN é inválido.');

  const number = rawNumber;
  const endpoint = new URL(portal.url || DEFAULT_ENDPOINT);
  if (endpoint.protocol !== 'https:' || endpoint.hostname !== 'comunicaapi.pje.jus.br') {
    throw new Error('O monitoramento DJEN aceita somente o endpoint oficial do CNJ.');
  }

  const cutoff = portal.cutoffDate || options.cutoffDate || null;
  const { start, end } = saoPauloDateWindow(Number(portal.lookbackDays || options.lookbackDays || 2), cutoff);

  const explicitTrackingSince = normalizeDateOnly(
    options.intimationTrackingSince
    || portal.intimationTrackingSince
    || process.env.ATRIUM_DJEN_TRACKING_SINCE
  );
  const intimationLookbackDays = Number(options.intimationLookbackDays || portal.intimationLookbackDays || 0);
  const intimationCutoffDate = explicitTrackingSince
    || (
      intimationLookbackDays
        ? saoPauloDateWindow(intimationLookbackDays).start
        : null
    );

  const result = await fetchPages({ endpoint, variant: number, uf, processQuery, start, end, portal, fetchImpl, sleep, onProgress: options.onProgress });

  const unique = [...new Map(result.items.map(item => [String(item.id), item])).values()];
  let historicalSkipped = 0;
  let inboxAdded = 0;
  let inboxUpdated = 0;

  for (const item of unique) {
    const outcome = appendDjenItem(item, portal, config, target, { intimationCutoffDate });
    if (outcome === 'historical') historicalSkipped += 1;
    else if (outcome === 'added') inboxAdded += 1;
    else if (outcome === 'updated') inboxUpdated += 1;
  }

  return {
    records: unique.length,
    announced: result.count,
    complete: result.complete,
    start,
    end,
    historicalSkipped,
    inboxAdded,
    inboxUpdated,
    trackingSince: explicitTrackingSince || null
  };
}

async function fetchPages({ endpoint, variant, uf, processQuery = '', start, end, portal, fetchImpl, sleep, onProgress }) {
  const items = [];
  // A API oficial do CNJ aceita no máximo 100 itens por página; usar o teto
  // reduz o número de requisições (e o consumo de quota) sem alterar o total.
  const pageSize = Math.min(100, Math.max(1, Number(portal.pageSize || 100)));
  // Guarda de quota: orçamento de itens por termo/run limita as páginas lidas
  // (2000 itens por padrão, igual ao teto anterior de 40 páginas × 50 itens).
  const maxItemsPerTerm = Math.min(10_000, Math.max(pageSize, Number(portal.maxItemsPerTerm || 2000)));
  const maxPages = Math.min(200, Math.max(1, Number(portal.maxPages || Math.ceil(maxItemsPerTerm / pageSize))));
  let count = null;
  let pageRetries = 0;

  for (let pagina = 1; pagina <= maxPages; pagina += 1) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      ...(processQuery ? { numeroProcesso: processQuery } : { numeroOab: variant, ufOab: uf }),
      dataDisponibilizacaoInicio: start,
      dataDisponibilizacaoFim: end,
      pagina: String(pagina),
      itensPorPagina: String(pageSize)
    }).toString();

    if (typeof onProgress === 'function') {
      try { onProgress({ page: pagina, items: items.length, total: count, status: 'fetching' }); } catch {}
    }

    let response;
    try {
      response = await fetchWithTimeout(fetchImpl, url, Number(portal.timeoutMs || 20_000));
    } catch (err) {
      if (pageRetries < 2) {
        pageRetries += 1;
        await sleep(1500 * pageRetries);
        pagina -= 1;
        continue;
      }
      throw err;
    }

    // O DJEN responde 500/502/503 com "O sistema está muito ocupado" de forma
    // intermitente; a mesma consulta costuma passar segundos depois.
    if (response.status >= 500 && response.status <= 504 && pageRetries < 3) {
      pageRetries += 1;
      await sleep(2000 * pageRetries);
      pagina -= 1;
      continue;
    }

    if (response.status === 429) {
      if (pageRetries < 3) {
        pageRetries += 1;
        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'), 30_000);
        await sleep(retryAfterMs !== null ? retryAfterMs : 2000 * pageRetries);
        pagina -= 1;
        continue;
      }
      throw new Error(`DJEN limitou requisições (HTTP 429). Tente novamente em instantes.`);
    }

    if (response.status === 403 && isCloudFrontGeoBlock(response)) {
      throw new Error(`DJEN respondeu HTTP 403 (bloqueio CloudFront/WAF/GeoIP) para ${processQuery ? `o processo ${processQuery}` : `OAB ${variant}/${uf}`}. Use um IP brasileiro ou configure um proxy.`);
    }

    if (!response.ok) throw new Error(`DJEN respondeu HTTP ${response.status} para ${processQuery ? `o processo ${processQuery}` : `OAB ${variant}/${uf}`}.`);
    const maxResponseBytes = Number(portal.maxResponseBytes || DEFAULT_MAX_HTTP_BODY_BYTES);
    const payload = await readResponseJsonWithLimit(response, { maxBytes: maxResponseBytes, label: 'resposta do DJEN' });
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      break;
    }
    if (count === null) {
      // Sem count oficial confiável, não há como confirmar a última página:
      // a coleta para na primeira página e é declarada parcial (nunca complete:true).
      const rawCount = Object.prototype.hasOwnProperty.call(payload, 'count') ? payload.count : undefined;
      const parsedCount = (typeof rawCount === 'number' || (typeof rawCount === 'string' && rawCount.trim() !== ''))
        ? Number(rawCount)
        : Number.NaN;
      if (Number.isFinite(parsedCount) && parsedCount >= 0) count = Math.trunc(parsedCount);
    }
    const pageItems = Array.isArray(payload.items) ? payload.items.filter(validDjenItem) : [];

    if (!pageItems.length) {
      if (count === null) break;
      if (items.length >= count) {
        if (typeof onProgress === 'function') {
          try { onProgress({ page: pagina, items: items.length, total: count, status: 'done' }); } catch {}
        }
        break;
      }
      if (pageRetries >= 2) return { items, count: count ?? 0, complete: false };
      pageRetries += 1;
      pagina -= 1;
      await sleep(750 * pageRetries);
      continue;
    }

    pageRetries = 0;
    items.push(...pageItems);
    const countDisplay = count !== null ? ` de ${count}` : '';
    console.log(`  -> DJEN Página ${pagina}: +${pageItems.length} publicação(ões) lida(s) (total acumulado: ${items.length}${countDisplay})`);
    if (typeof onProgress === 'function') {
      try { onProgress({ page: pagina, items: items.length, total: count, status: 'received' }); } catch {}
    }
    if (count === null) break;
    if (items.length >= count) break;
    // Orçamento de quota esgotado: encerra a paginação e a coleta é marcada
    // como parcial no resultado (o termo entra na fila de falhas para retry).
    if (items.length >= maxItemsPerTerm) break;
    await sleep(Number(portal.requestSpacingMs || 400));
  }

  return { items, count: count ?? 0, complete: count !== null && items.length >= count };
}

export function decodeHtmlEntities(value) {
  if (!value) return '';
  const ENTITY_MAP = {
    nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
    ccedil: 'ç', Ccedil: 'Ç',
    aacute: 'á', Aacute: 'Á', eacute: 'é', Eacute: 'É', iacute: 'í', Iacute: 'Í', oacute: 'ó', Oacute: 'Ó', uacute: 'ú', Uacute: 'Ú',
    agrave: 'à', Agrave: 'À', egrave: 'è', Egrave: 'È', igrave: 'ì', Igrave: 'Ì', ograve: 'ò', Ograve: 'Ò', ugrave: 'ù', Ugrave: 'Ù',
    atilde: 'ã', Atilde: 'Ã', otilde: 'õ', Otilde: 'Õ', ntilde: 'ñ', Ntilde: 'Ñ',
    acirc: 'â', Acirc: 'Â', ecirc: 'ê', Ecirc: 'Ê', icirc: 'î', Icirc: 'Î', ocirc: 'ô', Ocirc: 'Ô', ucirc: 'û', Ucirc: 'Û',
    auml: 'ä', Auml: 'Ä', euml: 'ë', Euml: 'Ë', iuml: 'ï', Iuml: 'Ï', ouml: 'ö', Ouml: 'Ö', uuml: 'ü', Uuml: 'Ü',
    ordf: 'ª', ordm: 'º', deg: '°', sect: '§', copy: '©', reg: '®', trade: '™',
    ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', hellip: '…'
  };

  // Passagem única para evitar dupla decodificação (ex.: &amp;lt; -> &lt;, nunca <).
  return String(value).replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, named) => {
    if (dec) {
      const code = Number(dec);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10FFFF) {
        try { return String.fromCodePoint(code); } catch { return match; }
      }
      return match;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10FFFF) {
        try { return String.fromCodePoint(code); } catch { return match; }
      }
      return match;
    }
    if (Object.prototype.hasOwnProperty.call(ENTITY_MAP, named)) return ENTITY_MAP[named];
    const lower = named.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ENTITY_MAP, lower)) return ENTITY_MAP[lower];
    return match;
  });
}

export function appendDjenItem(item, portal, config, target, options = {}) {
  const rawNumber = djenProcessDigits(item) || String(item.numeroprocessocommascara || item.numeroProcesso || item.numero_processo || '');
  const process = formatProcessNumber(rawNumber);
  const baseExternalId = `djen:${item.id}`;
  let externalId = baseExternalId;
  const canceledReason = normalizeText(item.motivo_cancelamento || item.motivoCancelamento || '');
  const text = htmlToText(item.texto || '').slice(0, 20_000);
  const rawHtml = String(item.texto || '').slice(0, 200_000);
  const hasHtml = /<[a-z][^>]*>/i.test(rawHtml);
  const recipientRecords = Array.isArray(item.destinatarios) ? item.destinatarios.filter(value => normalizeText(value?.nome)) : [];
  const recipients = recipientRecords.map(value => normalizeText(value?.nome)).join(' · ');
  const availableAtRaw = String(item.data_disponibilizacao || item.dataDisponibilizacao || '').trim().slice(0, 10);
  const availableAt = normalizeDateOnly(availableAtRaw) || '';
  const derived = derivePublicationDate(availableAt);
  // Sem dia útil derivável (ex.: 9999-12-31), mantém a data informada pela fonte.
  const publishedAt = derived.publishedAt || availableAt;
  const communicationType = normalizeText(item.tipoComunicacao || 'Publicação judicial');
  const documentType = normalizeText(item.tipoDocumento || '');
  const court = normalizeText([item.siglaTribunal, item.nomeOrgao].filter(Boolean).join(' · ')) || 'DJEN/CNJ';
  const title = canceledReason ? `${communicationType} cancelada` : [communicationType, documentType].filter(Boolean).join(' · ');
  const description = normalizeText([item.nomeClasse, recipients, text, canceledReason && `Cancelamento: ${canceledReason}`].filter(Boolean).join(' · '));
  const term = `${config.monitoredTerm?.name || 'Advogado(a) Titular'} · ${config.monitoredTerm?.registration || 'OAB/UF 000000'}`;
  const monitoredTermId = termIdentity(config.monitoredTerm);
  const now = new Date().toISOString();
  const monitoredTerms = [...(config.monitoredTerms || []), config.monitoredTerm].filter(Boolean);
  const matchedTerms = monitoredTerms.filter(termItem => publicationMatchesTerm(item, termItem));
  const matchedOfficeTerm = matchedTerms.find(termItem => String(termItem?.scope || '').toLowerCase() !== 'private');
  const matchedPrivateTerm = matchedTerms.find(termItem => String(termItem?.scope || '').toLowerCase() === 'private');
  const configuredPrivate = String(config.monitoredTerm?.scope || '').toLowerCase() === 'private';
  const captureScope = matchedOfficeTerm || !configuredPrivate ? 'office' : 'private';
  const captureOwnerUserId = captureScope === 'private'
    ? String(config.monitoredTerm?.privateOwnerUserId || config.monitoredTerm?.ownerUserId || matchedPrivateTerm?.privateOwnerUserId || '').trim()
    : '';
  const processesWithNumber = process
    ? (target.processes || []).filter(candidate => String(candidate?.number || candidate?.externalId || '').replace(/\D/g, '') === process.replace(/\D/g, ''))
    : [];
  const existingProcess = captureScope === 'private'
    ? processesWithNumber.find(candidate => {
      const candidateScope = String(candidate?.scope || '').toLowerCase() === 'private' ? 'private' : 'office';
      return candidateScope === 'private' && String(candidate.privateOwnerUserId || candidate.ownerUserId || '') === captureOwnerUserId;
    })
    : processesWithNumber.find(candidate => String(candidate?.scope || '').toLowerCase() !== 'private');
  const basePublication = (target.intimations || []).find(record => String(record?.externalId || record?.id || '') === baseExternalId);
  if (captureScope === 'office') {
    // O escritório vence: cópias privadas da mesma comunicação do DJEN são
    // suprimidas e passam a apontar para o registro oficial do escritório.
    for (const record of target.intimations || []) {
      const key = String(record?.externalId || record?.id || '');
      if (key === baseExternalId) continue;
      if (!key.startsWith(`${baseExternalId}:private:`)) continue;
      if (record.scope !== 'private') continue;
      record.captureSuppressed = true;
      record.canonicalPublicationId = baseExternalId;
    }
    if (process) {
      const officeProcessId = `djen:process:${process.replace(/\D/g, '')}`;
      for (const record of target.processes || []) {
        if (String(record?.number || '').replace(/\D/g, '') !== process.replace(/\D/g, '')) continue;
        if (String(record?.scope || '').toLowerCase() !== 'private') continue;
        record.captureSuppressed = true;
        record.canonicalProcessId = officeProcessId;
      }
    }
  }
  if (captureScope === 'private') {
    if (!captureOwnerUserId) return 'skipped_private_without_owner';
    if (processesWithNumber.some(candidate => String(candidate?.scope || '').toLowerCase() !== 'private')) return 'skipped_office_owned';
    if (basePublication && basePublication.scope !== 'private') return 'skipped_office_owned';
    if (existingProcess?.scope === 'private'
      && String(existingProcess.privateOwnerUserId || existingProcess.ownerUserId || '') !== captureOwnerUserId) {
      return 'skipped_private_other_owner';
    }
    // Cada dono privado tem identidade própria da mesma comunicação do DJEN;
    // o registro legado em `djen:<id>` continua sendo reutilizado pelo dono.
    const ownedLegacy = (target.intimations || []).find(record => String(record?.externalId || record?.id || '') === baseExternalId
      && record.scope === 'private'
      && String(record.privateOwnerUserId || record.ownerUserId || '') === captureOwnerUserId);
    if (!ownedLegacy) externalId = `${baseExternalId}:private:${captureOwnerUserId}`;
  }
  const recipientPoles = new Set(recipientRecords.map(recipient => normalizePole(recipient.polo)).filter(Boolean));
  const singleRepresentedPole = matchedTerms.length > 0 && recipientPoles.size === 1;

  const discoveredContacts = recipientRecords.map((recipient, index) => {
    const name = normalizeText(recipient.nome);
    const selfParty = monitoredTerms.some(termItem => normalizeIdentity(termItem.name) === normalizeIdentity(name));
    const role = singleRepresentedPole && !selfParty ? 'cliente' : 'outro';
    const slug = normalizeIdentity(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || String(index + 1);
    const localIdentity = `djen:${process.replace(/\D/g, '') || item.id}:recipient:${slug}`;
    return {
      id: `contact:${localIdentity}`,
      name,
      contactRole: role,
      source: portal.name || 'DJEN/CNJ',
      relatedProcessNumbers: process ? [process] : [],
      monitoredTermIds: matchedTerms.map(termIdentity).filter(Boolean),
      scope: captureScope,
      ...(captureOwnerUserId ? { privateOwnerUserId: captureOwnerUserId } : {}),
      relationshipProvenance: {
        status: role === 'cliente' ? 'inferred-from-authoritative-source' : 'requires-human-confirmation',
        reason: selfParty ? 'monitored-professional-is-party' : role === 'cliente' ? 'djen-monitored-oab-single-recipient-pole' : 'djen-multiple-recipient-poles',
        source: portal.name || 'DJEN/CNJ',
        collectedAt: now
      },
      registeredAt: publishedAt || todayIsoInSaoPaulo(now),
      collectedAt: now
    };
  });
  target.contacts = mergeExternalContacts(target.contacts || [], discoveredContacts);
  if (process) {
    const representedContacts = discoveredContacts.filter(contact => contact.contactRole === 'cliente');
    const canonicalClient = representedContacts.length === 1
      ? target.contacts.find(contact => normalizeIdentity(contact.name) === normalizeIdentity(representedContacts[0].name)
        && (contact.relatedProcessNumbers || []).some(number => number.replace(/\D/g, '') === process.replace(/\D/g, '')))
      : null;
    const processDigits = process.replace(/\D/g, '');
    const processRecordId = captureScope === 'private'
      ? `djen:process:${processDigits}:private:${captureOwnerUserId}`
      : `djen:process:${processDigits}`;
    target.processes = mergeExternalProcesses(target.processes || [], [{
      id: processRecordId,
      externalId: processRecordId,
      number: process,
      source: portal.name || 'DJEN/CNJ',
      monitoring: 'active',
      ...(court ? { court } : {}),
      ...(normalizeText(item.nomeClasse) ? { actionType: normalizeText(item.nomeClasse) } : {}),
      ...(availableAt ? { registeredAt: availableAt, latestPublicationAt: publishedAt || availableAt } : {}),
      ...(title ? { latestPublicationTitle: decodeHtmlEntities(title) } : {}),
      monitoredTermIds: uniqueStrings([monitoredTermId, ...matchedTerms.map(termIdentity)]),
      scope: captureScope,
      ...(captureOwnerUserId ? { privateOwnerUserId: captureOwnerUserId } : {}),
      ...(canonicalClient?.id ? { client: canonicalClient.name, contactId: canonicalClient.id } : {})
    }]);
    if (process) {
      const mergedProcess = (target.processes || []).find(candidate => String(candidate?.id || '') === processRecordId);
      if (mergedProcess) {
        if (captureScope === 'office') {
          mergedProcess.scope = 'office';
          delete mergedProcess.privateOwnerUserId;
          delete mergedProcess.ownerUserId;
        } else if (!mergedProcess.scope) {
          mergedProcess.scope = 'private';
          mergedProcess.privateOwnerUserId = captureOwnerUserId;
        }
      }
    }
  }

  const existing = (target.intimations || []).find(record => (record.externalId || record.id) === externalId);
  if (existing) {
    if (captureScope === 'private' && existing.scope !== 'private') return 'skipped_office_owned';
    if (captureScope === 'private' && existing.scope === 'private'
      && String(existing.privateOwnerUserId || existing.ownerUserId || '') !== captureOwnerUserId) {
      return 'skipped_private_other_owner';
    }
    if (captureScope === 'office' && existing.scope === 'private') {
      existing.scope = 'office';
      delete existing.privateOwnerUserId;
      delete existing.ownerUserId;
    }
  }

  // Filtrar intimações para a caixa de entrada apenas se for publicação anterior ao marco e ainda não existir
  if (!existing && options.intimationCutoffDate && availableAt && availableAt < options.intimationCutoffDate) {
    return 'historical';
  }

  const publicationLawyers = extractDjenLawyers(item);
  const lawyersLabel = formatDjenLawyers(publicationLawyers);

  const incoming = {
    id: externalId,
    externalId,
    source: portal.name || 'DJEN/CNJ',
    type: 'djen',
    title: decodeHtmlEntities(title),
    text: decodeHtmlEntities(text),
    ...(hasHtml ? { rawHtml, hasHtml: true } : {}),
    description: decodeHtmlEntities(description),
    court: decodeHtmlEntities(court),
    process,
    client: decodeHtmlEntities(recipients),
    disponibilizadoEm: availableAt,
    publishedAt,
    term,
    monitoredTermIds: monitoredTermId ? [monitoredTermId] : [],
    scope: captureScope,
    ...(captureOwnerUserId ? { privateOwnerUserId: captureOwnerUserId } : {}),
    ...(publicationLawyers.length ? { publicationLawyers, lawyers: lawyersLabel } : {}),
    status: 'nova',
    unread: true,
    createdAt: now,
    certificateUrl: safeCertificateUrl(item.hash),
    officialLink: safeOfficialLink(item.link || item.url)
  };

  if (!existing) {
    if (!Array.isArray(target.intimations)) target.intimations = [];
    target.intimations.push(incoming);
    return 'added';
  }

  for (const field of ['source', 'type', 'title', 'text', 'rawHtml', 'hasHtml', 'description', 'court', 'process', 'client', 'disponibilizadoEm', 'publishedAt', 'certificateUrl', 'officialLink']) {
    if (incoming[field] !== '' && incoming[field] !== null && incoming[field] !== undefined) existing[field] = incoming[field];
  }
  existing.monitoredTermIds = [...new Set([...(existing.monitoredTermIds || []), ...incoming.monitoredTermIds].filter(Boolean))];
  existing.term ||= term;
  if (publicationLawyers.length) {
    const mergedLawyers = mergeDjenLawyers(existing.publicationLawyers, publicationLawyers);
    existing.publicationLawyers = mergedLawyers;
    existing.lawyers = formatDjenLawyers(mergedLawyers);
  }
  return 'updated';
}

function termIdentity(term) {
  if (!term || typeof term !== 'object') return '';
  if (String(term.id || '').trim()) return String(term.id).trim();
  const registration = String(term.registration || '');
  const uf = String(term.oabUf || registration.match(/OAB\s*[\/\-]?\s*([A-Z]{2})/i)?.[1] || '').toUpperCase();
  const number = String(term.oabNumber || registration).replace(/\D/g, '');
  if (uf && number) return `oab:${uf}:${number}`;
  return normalizeText(term.name || '').toLocaleLowerCase('pt-BR');
}

/**
 * Advogados citados na comunicação (fonte oficial), normalizados e deduplicados.
 * Somente o que o DJEN declara — nunca inferência por nome de parte.
 */
export function extractDjenLawyers(item) {
  const links = Array.isArray(item?.destinatarioadvogados) ? item.destinatarioadvogados : [];
  const lawyers = [];
  const seen = new Set();
  for (const link of links) {
    const lawyer = link?.advogado && typeof link.advogado === 'object' ? link.advogado : link;
    const name = normalizeText(lawyer?.nome).slice(0, 160);
    const oab = String(lawyer?.numero_oab || lawyer?.numeroOab || lawyer?.oab || '').replace(/\D/g, '').slice(0, 12);
    const uf = normalizeText(lawyer?.uf_oab || lawyer?.ufOab || lawyer?.uf || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
    if (!name && !oab) continue;
    const key = oab ? `oab:${uf}:${oab}` : `name:${normalizeIdentity(name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lawyers.push({ name, oab, uf });
    if (lawyers.length >= 12) break;
  }
  return lawyers;
}

export function formatDjenLawyers(lawyers) {
  return (Array.isArray(lawyers) ? lawyers : [])
    .map(lawyer => {
      const name = String(lawyer?.name || '').trim();
      const uf = String(lawyer?.uf || '').trim().toUpperCase();
      const oab = String(lawyer?.oab || '').replace(/\D/g, '');
      if (!oab) return name;
      return `${name ? `${name} ` : ''}(OAB/${uf || 'UF'} ${oab})`.trim();
    })
    .filter(Boolean)
    .join(' · ')
    .slice(0, 400);
}

function mergeDjenLawyers(current, incoming) {
  const merged = [];
  const seen = new Set();
  for (const lawyer of [...(Array.isArray(current) ? current : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const name = String(lawyer?.name || '').trim().slice(0, 160);
    const oab = String(lawyer?.oab || '').replace(/\D/g, '').slice(0, 12);
    const uf = String(lawyer?.uf || '').trim().toUpperCase().slice(0, 2);
    if (!name && !oab) continue;
    const key = oab ? `oab:${uf}:${oab}` : `name:${normalizeIdentity(name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ name, oab, uf });
    if (merged.length >= 12) break;
  }
  return merged;
}

function publicationMatchesTerm(item, term) {
  // Processo acompanhado pelo número não representa advogado: nunca infere cliente.
  if (String(term?.type || '').toLowerCase() === 'process') return false;
  const termOab = String(term?.oabNumber || term?.registration || '').replace(/\D/g, '');
  const registration = String(term?.registration || '');
  const termUf = normalizeText(term?.oabUf || registration.match(/OAB\s*[\/\-]?\s*([A-Z]{2})/i)?.[1] || '').toUpperCase();
  const termName = normalizeIdentity(term?.name);
  return extractDjenLawyers(item).some(lawyer => {
    if (termOab && lawyer.oab) return termOab === lawyer.oab && (!termUf || !lawyer.uf || termUf === lawyer.uf);
    return Boolean(termName && lawyer.name && termName === normalizeIdentity(lawyer.name));
  });
}

function normalizeIdentity(value) {
  return normalizeBounded(normalizeText(value), 'NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR');
}

function normalizePole(value) {
  const pole = normalizeText(value).toUpperCase();
  return pole === 'A' || pole === 'AT' || pole === 'ATIVO' ? 'active'
    : pole === 'P' || pole === 'PA' || pole === 'PASSIVO' ? 'passive'
      : pole || '';
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(value => String(value || '').trim()).filter(Boolean))];
}

export function djenProcessDigits(item) {
  return String(
    item?.numeroprocessocommascara
    || item?.numeroProcesso
    || item?.numero_processo
    || ''
  ).replace(/\D/g, '');
}

export function validDjenItem(item) {
  const digits = djenProcessDigits(item);
  return Boolean(
    item
    && typeof item === 'object'
    && item.id !== undefined
    && item.id !== null
    && String(item.id).trim() !== ''
    && /^\d{20}$/.test(digits)
    && !/^0{20}$/.test(digits)
  );
}

export function normalizeDateOnly(value) {
  const raw = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const parsed = new Date(`${raw}T12:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    return null;
  }
  return raw;
}

function safeCertificateUrl(hash) {
  const value = String(hash || '');
  return /^[A-Za-z0-9_-]{10,200}$/.test(value) ? `${DEFAULT_ENDPOINT}/${value}/certidao` : '';
}

function safeOfficialLink(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && /(^|\.)jus\.br$/i.test(url.hostname) ? url.href : '';
  } catch { return ''; }
}

export function formatProcessNumber(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length !== 20) return '';
  return `${digits.slice(0, 7)}-${digits.slice(7, 9)}.${digits.slice(9, 13)}.${digits.slice(13, 14)}.${digits.slice(14, 16)}.${digits.slice(16)}`;
}

export function stripHtmlBlockTags(input, tags = ['script', 'style']) {
  let text = String(input || '');
  for (const tag of tags) {
    const openNeedle = `<${tag}`;
    const closeNeedle = `</${tag}`;
    const lower = text.toLowerCase();
    let out = '';
    let cursor = 0;
    let changed = false;
    while (cursor < text.length) {
      const openIdx = lower.indexOf(openNeedle, cursor);
      if (openIdx === -1) break;
      const boundary = lower[openIdx + openNeedle.length] || '';
      if (boundary && !/[\s>\/]/.test(boundary)) {
        out += text.slice(cursor, openIdx + openNeedle.length);
        cursor = openIdx + openNeedle.length;
        continue;
      }
      changed = true;
      out += text.slice(cursor, openIdx);
      out += ' ';
      const closeIdx = lower.indexOf(closeNeedle, openIdx + openNeedle.length);
      if (closeIdx === -1) {
        cursor = text.length;
        break;
      }
      const endClose = lower.indexOf('>', closeIdx + closeNeedle.length);
      cursor = endClose === -1 ? text.length : endClose + 1;
    }
    if (changed) {
      if (cursor < text.length) out += text.slice(cursor);
      text = out;
    }
  }
  return text;
}

function htmlToText(value) {
  const stripped = stripHtmlBlockTags(String(value || ''), ['script', 'style'])
    .replace(/<[^>]+>/g, ' ');
  return normalizeText(decodeHtmlEntities(stripped));
}

function normalizeText(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }

function saoPauloDateWindow(days, cutoffDate) {
  const end = dateInSaoPaulo(new Date());
  const validCutoff = normalizeDateOnly(cutoffDate);
  if (validCutoff) {
    return { start: validCutoff > end ? end : validCutoff, end };
  }
  const safeDays = Math.min(365, Math.max(1, Number.isFinite(days) ? Math.trunc(days) : 2));
  const startDate = new Date(`${end}T12:00:00-03:00`);
  startDate.setDate(startDate.getDate() - (safeDays - 1));
  return { start: dateInSaoPaulo(startDate), end };
}

function dateInSaoPaulo(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

async function fetchWithTimeout(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(60_000, Math.max(1_000, timeoutMs)));
  try {
    return await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'ATRIUM-Senda/3.6 (+monitoramento-local)' },
      redirect: 'error',
      signal: controller.signal
    });
  } finally { clearTimeout(timer); }
}

function parseRetryAfterMs(headerValue, maxMs = 30_000) {
  if (headerValue === null || headerValue === undefined) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(maxMs, Math.max(0, seconds * 1000));
  }
  // Exige formato HTTP-date (RFC 7231 contém dia/mês por extenso), evitando que V8
  // aceite strings numéricas malformadas como '-5' ou '1.5' em Date.parse.
  if (!/[a-zA-Z]{3}/.test(raw)) return null;
  const parsedDate = Date.parse(raw);
  if (!Number.isFinite(parsedDate)) return null;
  return Math.min(maxMs, Math.max(0, parsedDate - Date.now()));
}

function isCloudFrontGeoBlock(response) {
  const server = String(response?.headers?.get?.('server') || '').toLowerCase();
  const xCache = String(response?.headers?.get?.('x-cache') || '').toLowerCase();
  return server.includes('cloudfront') || xCache.includes('cloudfront');
}

export const djenInternals = {
  djenProcessDigits,
  formatProcessNumber,
  htmlToText,
  isCloudFrontGeoBlock,
  normalizeDateOnly,
  parseRetryAfterMs,
  safeOfficialLink,
  saoPauloDateWindow,
  termIdentity,
  validDjenItem
};
