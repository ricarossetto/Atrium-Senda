import { CivelError, CIVEL_SPECIES, buildCivelCalculation, describeCivelInput } from '../calc/civel.mjs';
import { TrabalhistaError, buildTrabalhistaCalculation, describeTrabalhistaInput } from '../calc/trabalhista.mjs';
import { PrevidenciarioError, buildPrevidenciarioCalculation, describePrevidenciarioInput } from '../calc/previdenciario.mjs';
import { TempoContribuicaoError, calcularPeriodoGraca, calcularTempoContribuicao } from '../calc/tempo-contribuicao.mjs';
import { PcdError, avaliarAposentadoriaPcd } from '../calc/pcd.mjs';
import { RetornoError, calcularRetorno, fatorPrevidenciario } from '../calc/retorno.mjs';
import { ProjecaoError, envelopeProjecao } from '../calc/projecao.mjs';
import { PensaoError, envelopePensao } from '../calc/pensao.mjs';
import { QualidadeSeguradoError, avaliarQualidadeSegurado } from '../calc/qualidade-segurado.mjs';
import { CnisError, parseCnisText } from '../calc/cnis.mjs';
import { CnisExtratoError, parseCnisExtrato } from '../calc/cnis-extrato.mjs';
import { CnisPdfError, analisarPdfCnis } from '../calc/cnis-pdf.mjs';
import { CnisOcrError, createCnisOcr } from '../calc/cnis-ocr.mjs';
import { planilhaCnisModelo } from '../calc/cnis-planilha.mjs';
import { readCnisSpreadsheet } from '../spreadsheet-process.mjs';
import { spreadsheetReader } from './spreadsheet-reader.mjs';
import { resolverSerie, serializeRows, ultimaCompetencia, calcularJanela } from '../calc/source.mjs';
import { REGIME_TRACKS, regimeSummary } from '../calc/regimes.mjs';
import { TABELAS, resumoCatalogo } from '../calc/tribunais.mjs';
import { monthOf } from '../calc/calendar.mjs';
import { conferenceDeadline } from '../core/deadline-conference.mjs';
import { normalizeSuspensions } from '../../js/core/suspension-calendar.js';
import { FabricaError, FABRICA_LIMITS } from '../calc/fabrica.mjs';
import { mapFabricaCnisResult } from '../calc/cnis-oficial.mjs';
import { conferirIndicesOficiais } from '../calc/conferencia-indices.mjs';
import { CorrecaoCivelError, buildCorrecaoCalculation } from '../calc/civel-correcao.mjs';
import { AmortizacaoCivelError, buildAmortizacaoCalculation } from '../calc/civel-amortizacao.mjs';
import { SfhCivelError, buildSfhCalculation } from '../calc/civel-sfh.mjs';
import { JurosTvmCivelError, buildJurosTvmCalculation } from '../calc/civel-juros-tvm.mjs';
import { ReajusteCivelError, buildReajusteCalculation } from '../calc/civel-reajuste.mjs';
import { HtmImportCivelError, auditLegacyHtmSheet } from '../calc/civel-htm-import.mjs';
import { isSecretaryWorkspaceRestricted } from '../office/access-control.mjs';
import { publicClientAddress } from './client-address.mjs';
import { pruneRateLimitWindows } from '../security/network-guard.mjs';
import { normalizeBounded } from '../bounded-normalize.mjs';

const DOMAIN_ERRORS = new Set(['CivelError', 'CorrecaoCivelError', 'AmortizacaoCivelError', 'SfhCivelError', 'JurosTvmCivelError', 'ReajusteCivelError', 'HtmImportCivelError', 'CalcPdfError', 'TrabalhistaError', 'PrevidenciarioError', 'AtualizacaoError', 'TempoContribuicaoError', 'PcdError', 'RetornoError', 'ProjecaoError', 'PensaoError', 'QualidadeSeguradoError', 'TransicoesError', 'CnisError', 'CnisExtratoError', 'CnisPdfError', 'CnisOcrError', 'SerieError', 'TabelaError', 'TabelaFiscalError', 'CalendarError', 'DecimalError', 'IndicesError', 'RegimeError']);
const MAX_SERIES_YEARS = 20;
const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_PDF_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_BYTES = 12_000_000;
/** Trecho do texto em que se procura o cabeçalho da planilha. */
const MAX_CABECALHO_CNIS = 100_000;
// O teto do texto (1 MB) é conferido em civel-htm-import; aqui há folga para o escape do JSON.
const MAX_HTM_BODY_BYTES = 2_500_000;

const DEFAULT_BINARY_SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
});

function sendDownloadBinary(sendBinary, response, bytes, headers) {
  const mergedHeaders = {
    ...DEFAULT_BINARY_SECURITY_HEADERS,
    ...headers
  };
  if (typeof sendBinary === 'function') {
    sendBinary(response, 200, bytes, mergedHeaders);
    return;
  }
  response.writeHead(200, {
    ...mergedHeaders,
    'Content-Length': bytes.length
  });
  response.end(bytes);
}

export function createCalcHttpHandler({ source, assertAuthenticated, readJson, json, ocr = null, fabrica = null, sendBinary = null, readAppStateEnvelope = null, withDocumentProcessingSlot = null } = {}) {
  if (!source || typeof source.rows !== 'function' || typeof source.taxaLegalRates !== 'function') {
    throw new TypeError('Fonte de séries dos cálculos é obrigatória.');
  }
  if (typeof assertAuthenticated !== 'function' || typeof readJson !== 'function' || typeof json !== 'function') {
    throw new TypeError('Dependências HTTP dos cálculos são obrigatórias.');
  }
  const windows = new Map();
  let tabelaOficial = { at: 0, dados: null };

  function assertCalcAccess(request, requireCsrf = false) {
    const session = requireCsrf ? assertAuthenticated(request, true) : assertAuthenticated(request);
    if (isSecretaryWorkspaceRestricted(session)) {
      throw Object.assign(new Error('Acesso às calculadoras não é permitido para o perfil de secretaria.'), { statusCode: 403 });
    }
    return session;
  }

  async function carregarTabelaOficial() {
    if (tabelaOficial.dados && Date.now() - tabelaOficial.at < 6 * 60 * 60 * 1000) return tabelaOficial.dados;
    const envelope = await fabrica.indices('tabela');
    const dados = envelope?.result;
    if (!dados || typeof dados !== 'object' || Array.isArray(dados)) {
      throw new FabricaError('A Fábrica de Cálculos não retornou a tabela oficial de índices.', { statusCode: 502, code: 'FABRICA_INVALID_TABLE' });
    }
    tabelaOficial = { at: Date.now(), dados };
    return dados;
  }

  return async function handleCalcRequest(req, res, url) {
    if (!url.pathname.startsWith('/api/calc/')) return false;
    try {
      return await dispatch(req, res, url);
    } catch (error) {
      if (DOMAIN_ERRORS.has(error?.name) && !error.statusCode) error.statusCode = 400;
      // Mês sem índice publicado: mensagem clara em vez do texto interno da série.
      const lacuna = error?.name === 'IndicesError' ? /sem valor para (\d{4})-(\d{2})/.exec(String(error.message || '')) : null;
      if (lacuna) {
        error.message = `O índice de ${lacuna[2]}/${lacuna[1]} ainda não foi publicado ou não está na base. Escolha uma data de atualização anterior ou ajuste as datas dos itens.`;
      }
      throw error;
    }

    async function dispatch(request, response, parsedUrl) {
      if (request.method === 'GET' && parsedUrl.pathname === '/api/calc/catalog') {
        assertCalcAccess(request);
        enforceRateLimit(windows, request, response);
        json(response, 200, catalogPayload(source));
        return true;
      }
      if (request.method === 'GET' && parsedUrl.pathname === '/api/calc/tables') {
        assertCalcAccess(request);
        enforceRateLimit(windows, request, response);
        json(response, 200, { ok: true, resumo: resumoCatalogo(), tabelas: Object.values(TABELAS) });
        return true;
      }
      if (request.method === 'GET' && parsedUrl.pathname.startsWith('/api/calc/series/')) {
        assertCalcAccess(request);
        enforceRateLimit(windows, request, response);
        const key = decodeURIComponent(parsedUrl.pathname.slice('/api/calc/series/'.length));
        const resolved = resolverSerie(key);
        const from = parsedUrl.searchParams.get('from');
        const to = parsedUrl.searchParams.get('to');
        if (!from || !to) throw new CivelError('Informe from e to (AAAA-MM-DD) para consultar a série.');
        assertWindow(from, to);
        const rows = await source.rows(resolved.key, from, to);
        json(response, 200, {
          ok: true,
          serie: { key: resolved.key, rotulo: resolved.rotulo, code: resolved.entry.code, kind: resolved.entry.kind },
          ultimaCompetencia: ultimaCompetencia(rows),
          rows: serializeRows(rows, resolved.entry.kind)
        });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/civel/preview') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, await previewCivel(body, source));
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/civel/conferencia-oficial') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        requireFabrica(fabrica);
        const calculo = (await previewCivel(body, source)).calculo;
        const tabela = await carregarTabelaOficial();
        json(response, 200, { ok: true, conferencia: conferirIndicesOficiais(calculo, tabela) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/civel/correcao') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, await previewCorrecaoCivel(body, source));
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/civel/amortizacao') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, { ok: true, calculo: buildAmortizacaoCalculation(body) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/civel/sfh') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, { ok: true, calculo: buildSfhCalculation(body) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/civel/tvm') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, { ok: true, calculo: buildJurosTvmCalculation(body) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/civel/reajuste') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, await previewReajusteCivel(body, source));
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/civel/importar-htm') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_HTM_BODY_BYTES);
        const diagnostico = auditLegacyHtmSheet(body?.html ?? body?.content ?? '');
        json(response, 200, { ok: true, diagnostico });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/relatorio-pdf') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PDF_REPORT_BYTES);
        const { renderCalcReportPdf } = await import('../calc/pdf/calc-report.mjs');
        const pdf = renderCalcReportPdf(body || {});
        const accept = String(request.headers?.accept || '');
        const wantsJsonOnly = accept.includes('application/json') && !accept.includes('application/pdf');
        if (wantsJsonOnly) {
          json(response, 200, {
            ok: true,
            filename: pdf.filename,
            pageCount: pdf.pageCount,
            sha256: pdf.sha256,
            bytesBase64: pdf.bytes.toString('base64')
          });
          return true;
        }
        const safeFilename = String(pdf.filename || 'atrium-memorial.pdf').replace(/[^a-zA-Z0-9._-]/g, '-');
        const headers = {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${safeFilename}"`,
          'Cache-Control': 'no-store, private',
          'X-Atrium-Pdf-Pages': String(pdf.pageCount),
          'X-Atrium-Pdf-Sha256': pdf.sha256
        };
        sendDownloadBinary(sendBinary, response, pdf.bytes, headers);
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/deadline/conference') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
        const explicitSuspensions = Array.isArray(payload.suspensions) ? payload.suspensions : [];
        let workspaceSuspensions = [];
        if (typeof readAppStateEnvelope === 'function') {
          try {
            const envelope = await readAppStateEnvelope();
            workspaceSuspensions = normalizeSuspensions(envelope?.state?.settings?.suspensions)
              .map(entry => ({ from: entry.start, to: entry.end }));
          } catch {
            workspaceSuspensions = [];
          }
        }
        const mergedSuspensions = [];
        const seenRanges = new Set();
        for (const entry of workspaceSuspensions) {
          const key = `${entry.from}:${entry.to}`;
          if (!seenRanges.has(key)) {
            seenRanges.add(key);
            mergedSuspensions.push(entry);
          }
        }
        for (const entry of explicitSuspensions) {
          const from = String(entry?.from || entry?.start || '').trim();
          const to = String(entry?.to || entry?.end || from).trim();
          const key = `${from}:${to}`;
          if (from && seenRanges.has(key)) continue;
          if (from) seenRanges.add(key);
          mergedSuspensions.push(entry);
        }
        const conference = conferenceDeadline({ ...payload, suspensions: mergedSuspensions });
        if (!conference.ok) {
          const messages = {
            'invalid-start-date': 'Informe a data inicial no formato AAAA-MM-DD (entre os anos 1900 e 9999).',
            'invalid-days': `Informe um número inteiro de 1 a ${conference.maxDays || 365} dias.`,
            'invalid-mode': 'Contagem deve ser dias úteis ou corridos, e a direção depois ou antes do início.',
            'invalid-suspension-range': 'Período de suspensão inválido: a data inicial não pode ser posterior à data final.',
            'suspension-overflow': 'As suspensões informadas bloqueiam a busca do próximo dia útil por mais de 365 dias.',
            'date-out-of-range': 'A data resultante da conferência ficou fora do intervalo válido (anos 1900 a 9999).'
          };
          throw Object.assign(new Error(messages[conference.reason] || 'Conferência inválida.'), { statusCode: 400 });
        }
        json(response, 200, { ok: true, conference });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/trabalhista/preview') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, { ok: true, entradas: describeTrabalhistaInput(body), calculo: buildTrabalhistaCalculation(body) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/previdenciario/preview') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, { ok: true, entradas: describePrevidenciarioInput(body), calculo: buildPrevidenciarioCalculation(body) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/tempo/preview') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new TempoContribuicaoError('Informe um objeto com os vínculos ou a última contribuição para calcular tempo ou qualidade de segurado.');
        }
        const resposta = { ok: true };
        if (Array.isArray(body.vinculos) && body.vinculos.length > 0) {
          resposta.tempo = calcularTempoContribuicao({ vinculos: body.vinculos, dataReferencia: body.dataReferencia });
        }
        if (body.ultimaContribuicao) {
          resposta.qualidade = calcularPeriodoGraca({
            ultimaContribuicao: body.ultimaContribuicao,
            contribuicoesMeses: body.contribuicoesMeses,
            dataReferencia: body.dataReferencia,
            desempregoComprovado: body.desempregoComprovado === true
          });
        }
        if (!resposta.tempo && !resposta.qualidade) {
          throw new TempoContribuicaoError('Informe vínculos ou a última contribuição para calcular tempo ou qualidade de segurado.');
        }
        json(response, 200, resposta);
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/previdenciario/complementar') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new RetornoError('Informe um objeto com os dados de PcD, fator previdenciário ou retorno para a análise complementar.');
        }
        const resposta = { ok: true };
        if (body.pcd) resposta.pcd = avaliarAposentadoriaPcd(body.pcd);
        if (body.fator) resposta.fator = fatorPrevidenciario(body.fator);
        if (body.retorno) resposta.retorno = calcularRetorno(body.retorno);
        if (!resposta.pcd && !resposta.fator && !resposta.retorno) {
          throw new RetornoError('Informe os dados de PcD, fator previdenciário ou retorno para a análise complementar.');
        }
        json(response, 200, resposta);
        return true;
      }
      /* --- Portas dos três motores que faltavam (projecao.rs, pension.rs, quality.rs) ---
       * Cada rota tem uma responsabilidade e devolve envelope de domínio no mesmo
       * contrato do LC 142: `status`, `legal_validation_performed: false`,
       * `actual_entitlement_verified: false` e `data.native_result` quando há
       * resultado. Bloqueio/ausência de suporte devolve `data: null`. */
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/previdenciario/projecao') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, { ok: true, ...envelopeProjecao(body) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/previdenciario/pensao') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, { ok: true, ...envelopePensao(body) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/previdenciario/qualidade-segurado') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        json(response, 200, { ok: true, ...avaliarQualidadeSegurado(body) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/cnis/parse') {
        const session = assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_IMPORT_BYTES);
        const baseOcr = ocr || createCnisOcr();
        const guardedOcr = typeof withDocumentProcessingSlot === 'function'
          ? { ...baseOcr, reconhecer: input => withDocumentProcessingSlot(session?.workspaceId || 'default', () => baseOcr.reconhecer(input)) }
          : baseOcr;
        json(response, 200, { ok: true, ...(await analisarEntradaCnis(body, guardedOcr, { leitor: spreadsheetReader(session, response) })) });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/cnis/importar') {
        const session = assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        const body = await readJson(request, MAX_IMPORT_BYTES);
        const baseOcr = ocr || createCnisOcr();
        const guardedOcr = typeof withDocumentProcessingSlot === 'function'
          ? { ...baseOcr, reconhecer: input => withDocumentProcessingSlot(session?.workspaceId || 'default', () => baseOcr.reconhecer(input)) }
          : baseOcr;
        json(response, 200, { ok: true, ...(await importarCnisOficialOuLocal({ body, fabrica, ocr: guardedOcr, leitor: spreadsheetReader(session, response) })) });
        return true;
      }
      if (request.method === 'GET' && parsedUrl.pathname === '/api/calc/cnis/template') {
        assertCalcAccess(request);
        enforceRateLimit(windows, request, response);
        const modelo = planilhaCnisModelo();
        const linhas = [modelo.cabecalho.join(';'), ...modelo.linhas.map(linha => linha.join(';'))];
        const csvBytes = Buffer.from('\uFEFF' + linhas.join('\n'), 'utf8');
        sendDownloadBinary(sendBinary, response, csvBytes, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="modelo-cnis-atrium.csv"',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store, private'
        });
        return true;
      }
      if (request.method === 'GET' && parsedUrl.pathname === '/api/calc/fabrica/status') {
        assertCalcAccess(request);
        enforceRateLimit(windows, request, response);
        json(response, 200, {
          ok: true,
          configured: Boolean(fabrica?.configured),
          baseUrl: fabrica?.baseUrl || null,
          limits: FABRICA_LIMITS
        });
        return true;
      }
      if (request.method === 'GET' && parsedUrl.pathname === '/api/calc/fabrica/indices') {
        assertCalcAccess(request);
        enforceRateLimit(windows, request, response);
        requireFabrica(fabrica);
        const tabela = String(parsedUrl.searchParams.get('tabela') || 'tabela').trim().toLowerCase();
        const envelope = await fabrica.indices(tabela, {
          competenciaInicial: parsedUrl.searchParams.get('competenciaInicial') || null,
          competenciaFinal: parsedUrl.searchParams.get('competenciaFinal') || null,
          indice: parsedUrl.searchParams.getAll('indice')
        });
        json(response, 200, { ok: true, tabela, envelope });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname === '/api/calc/fabrica/documentos') {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        requireFabrica(fabrica);
        const body = await readJson(request, MAX_IMPORT_BYTES);
        const tipo = String(body?.tipo || 'cnis').trim().toLowerCase();
        const filename = String(body?.filename || `${tipo}.pdf`).slice(0, 120);
        let buffer = null;
        let text = null;
        if (typeof body?.base64 === 'string' && body.base64.trim()) {
          buffer = Buffer.from(body.base64, 'base64');
          if (buffer.length > MAX_IMPORT_BYTES) {
            throw new FabricaError('Documento acima do limite de envio da integração.', { statusCode: 413, code: 'FABRICA_PAYLOAD_TOO_LARGE' });
          }
        } else if (typeof body?.text === 'string' && body.text.trim()) {
          text = body.text.slice(0, 400_000);
        } else {
          throw new FabricaError('Envie o documento (PDF em base64 ou texto) para a leitura oficial.', { statusCode: 400, code: 'FABRICA_DOCUMENT_MISSING' });
        }
        const envelope = await fabrica.lerDocumento(tipo, { buffer, filename, text });
        // PII documental nunca é logada; a resposta segue para o fluxo autenticado da UI.
        json(response, 200, { ok: true, tipo, envelope });
        return true;
      }
      if (request.method === 'POST' && parsedUrl.pathname.startsWith('/api/calc/fabrica/calculo/')) {
        assertCalcAccess(request, true);
        enforceRateLimit(windows, request, response);
        requireFabrica(fabrica);
        const tipo = decodeURIComponent(parsedUrl.pathname.slice('/api/calc/fabrica/calculo/'.length)).trim().toLowerCase();
        const body = await readJson(request, MAX_PREVIEW_BYTES);
        const envelope = await callFabricaCalculo(fabrica, tipo, body);
        json(response, 200, { ok: true, tipo, envelope });
        return true;
      }
      json(response, 404, { message: 'Recurso de cálculos não encontrado.' });
      return true;
    }
  };
}

function requireFabrica(fabrica) {
  if (!fabrica || typeof fabrica.indices !== 'function') {
    throw new FabricaError('Integração com a Fábrica de Cálculos indisponível neste servidor.', {
      statusCode: 503,
      code: 'FABRICA_UNAVAILABLE'
    });
  }
  if (!fabrica.configured) {
    throw new FabricaError('A Fábrica de Cálculos não está configurada neste servidor (FC_API_KEY ausente).', {
      statusCode: 409,
      code: 'FABRICA_NOT_CONFIGURED'
    });
  }
}

async function callFabricaCalculo(fabrica, tipo, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new FabricaError('Payload de cálculo inválido para a Fábrica de Cálculos.', { statusCode: 400, code: 'FABRICA_INVALID_PAYLOAD' });
  }
  switch (tipo) {
    case 'tempo': return fabrica.calcularTempo(body);
    case 'tempo-grupos': return fabrica.calcularTempoPorGrupos(body);
    case 'tempo-prevjud': return fabrica.calcularTempoPrevjud(body);
    case 'atrasados': return fabrica.calcularAtrasados(body);
    case 'rmi': return fabrica.calcularRmi(body);
    case 'rmi-fundamento': return fabrica.calcularRmiPorFundamento(body);
    case 'rmi-desvinculada': return fabrica.calcularRmiDesvinculada(body);
    default:
      throw new FabricaError('Tipo de cálculo não suportado pela integração oficial.', { statusCode: 400, code: 'FABRICA_CALC_TYPE' });
  }
}

function catalogPayload(source) {
  return {
    ok: true,
    series: source.catalog(),
    regimes: Object.entries(REGIME_TRACKS).map(([track, timeline]) => ({ track, regimes: timeline.map(regimeSummary) })),
    tabelas: { resumo: resumoCatalogo(), itens: Object.values(TABELAS) },
    especies: CIVEL_SPECIES
  };
}

export async function previewCivel(body, source) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new CivelError('Corpo do cálculo deve ser um objeto JSON.');
  }
  const keys = new Set();
  if (body.correcao && body.correcao.timeline) {
    for (const segment of body.correcao.timeline) keys.add(segment?.serie);
  } else if (body.correcao && body.correcao.serie) {
    keys.add(body.correcao.serie);
  }
  const juros = body.juros || { tipo: 'sem' };
  if (juros.tipo === 'serie-mensal') keys.add(juros.serie);
  keys.delete(undefined);
  keys.delete(null);
  const resolvedKeys = [...keys].map(key => resolverSerie(key).key);

  const dates = [];
  for (const item of Array.isArray(body.itens) ? body.itens : []) {
    if (item?.data) dates.push(item.data);
    if (item?.jurosDe) dates.push(item.jurosDe);
  }
  if (body.jurosCompensatorios?.jurosDe) {
    dates.push(body.jurosCompensatorios.jurosDe);
  }
  if (dates.length === 0 || !body.atualizacaoAte) {
    throw new CivelError('Informe itens com data e a data de atualização.');
  }
  const fromIso = dates.slice().sort()[0];
  const window = calcularJanela(fromIso, body.atualizacaoAte);
  const loaded = new Map();
  for (const key of resolvedKeys) {
    loaded.set(key, await source.rows(key, window.from, window.to));
  }
  const deps = {
    seriesRows: key => {
      const serieChave = resolverSerie(key).key;
      const found = loaded.get(serieChave);
      if (!found) throw new CivelError(`Série ${key} não carregada para o período do cálculo.`);
      return found;
    }
  };
  let taxaLegalFonte = null;
  if (juros.tipo === 'taxa-legal' || juros.tipo === 'transicao-lei-14905') {
    const tlFrom = window.from < '2024-08-01' ? '2024-08-01' : window.from;
    const rows = window.to >= '2024-08-01' ? await source.rows('TAXA-LEGAL', tlFrom, window.to) : [];
    const rates = new Map(rows.map(row => [row.period, row.value]));
    deps.taxaLegalRates = () => rates;
    taxaLegalFonte = { serie: 'TAXA-LEGAL', ultimaCompetencia: ultimaCompetencia(rows) };
  }
  const calculo = buildCivelCalculation(body, deps);
  return {
    ok: true,
    entradas: describeCivelInput(body),
    series: resolvedKeys.map(key => ({
      key,
      ultimaCompetencia: ultimaCompetencia(loaded.get(key))
    })),
    taxaLegal: taxaLegalFonte,
    calculo
  };
}

export async function previewCorrecaoCivel(body, source) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new CorrecaoCivelError('Corpo do cálculo de correção deve ser um objeto JSON.');
  }
  const seriePrincipal = resolverSerie(body.serie || body.indice || 'IPCA').key;
  const lowDate = body.dataFinal < body.dataInicial ? body.dataFinal : body.dataInicial;
  const highDate = body.dataFinal < body.dataInicial ? body.dataInicial : body.dataFinal;
  const window = calcularJanela(lowDate, highDate);
  const keys = new Set([seriePrincipal]);
  const comparadasLimitadas = [];
  if (Array.isArray(body.seriesComparadas)) {
    for (const s of body.seriesComparadas) {
      if (comparadasLimitadas.length >= 5) break;
      try {
        const resolved = resolverSerie(s).key;
        if (!comparadasLimitadas.includes(resolved)) {
          comparadasLimitadas.push(resolved);
          keys.add(resolved);
        }
      } catch {}
    }
  }
  const loaded = new Map();
  for (const key of keys) {
    loaded.set(key, await source.rows(key, window.from, window.to));
  }
  const calculo = buildCorrecaoCalculation(
    { ...body, serie: seriePrincipal, ...(Array.isArray(body.seriesComparadas) ? { seriesComparadas: comparadasLimitadas } : {}) },
    {
      seriesRows: key => {
        const serieChave = resolverSerie(key).key;
        const found = loaded.get(serieChave);
        if (!found) throw new CorrecaoCivelError(`Série ${key} não carregada.`);
        return found;
      }
    }
  );
  return { ok: true, calculo };
}

export async function previewReajusteCivel(body, source) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ReajusteCivelError('Corpo do cálculo de reajuste deve ser um objeto JSON.');
  }
  const seriePrincipal = resolverSerie(body.serie || body.indice || 'IGP-M').key;
  const inicio = String(body.competenciaInicio || '');
  const fim = String(body.competenciaFim || new Date().toISOString().slice(0, 7));
  const window = calcularJanela(`${inicio}-01`, `${fim}-01`);
  const rows = await source.rows(seriePrincipal, window.from, window.to);
  const calculo = buildReajusteCalculation(
    { ...body, serie: seriePrincipal },
    { seriesRows: () => rows }
  );
  return { ok: true, calculo };
}

export function assertWindow(from, to) {
  const fromPeriod = monthOf(from);
  const toPeriod = monthOf(to);
  if (fromPeriod > toPeriod) throw new CivelError(`Período inválido: ${from} é posterior a ${to}.`);
  const years = Number(toPeriod.slice(0, 4)) - Number(fromPeriod.slice(0, 4));
  if (years > MAX_SERIES_YEARS) throw new CivelError(`Intervalo máximo de ${MAX_SERIES_YEARS} anos por consulta.`);
  return { fromPeriod, toPeriod };
}

/**
 * Importação unificada do CNIS: usa a extração oficial da Fábrica de Cálculos
 * quando a chave está configurada e cai para a leitura local com aviso honesto
 * quando a oficial falha ou não reconhece o documento. O formato de resposta é
 * o mesmo nos dois caminhos (vinculos, competencias, resumo, avisos).
 */
export async function importarCnisOficialOuLocal({ body, fabrica = null, ocr = null, leitor } = {}) {
  const temBase64 = typeof body?.base64 === 'string' && body.base64.trim();
  const texto = typeof body?.texto === 'string' && body.texto.trim()
    ? body.texto
    : (typeof body?.content === 'string' && body.content.trim() ? body.content : '');
  const podeOficial = Boolean(fabrica?.configured) && (temBase64 || Boolean(texto));

  const local = async () => analisarEntradaCnis(body, ocr || createCnisOcr(), { leitor });

  if (podeOficial) {
    try {
      const envelope = temBase64
        ? await fabrica.lerDocumento('cnis', { buffer: Buffer.from(String(body.base64), 'base64'), filename: String(body.filename || 'cnis.pdf').slice(0, 120) })
        : await fabrica.lerDocumento('cnis', { text: String(texto).slice(0, 400_000), filename: String(body.filename || 'cnis.txt').slice(0, 120) });
      const mapeado = mapFabricaCnisResult(envelope?.result || {});
      if (mapeado.competencias.length > 0 || mapeado.vinculos.length > 0) return mapeado;
      // Extração oficial vazia: segunda opinião local, declarada ao usuário.
      try {
        const alternativa = await local();
        return {
          ...alternativa,
          fonte: 'local',
          oficial: false,
          avisos: ['A extração oficial não reconheceu dados neste documento; usamos a leitura local.', ...(Array.isArray(alternativa.avisos) ? alternativa.avisos : [])]
        };
      } catch {
        return mapeado;
      }
    } catch (error) {
      const alternativa = await local();
      return {
        ...alternativa,
        fonte: 'local',
        oficial: false,
        avisos: [
          `A extração oficial da Fábrica de Cálculos falhou (${String(error?.message || 'erro').slice(0, 200)}); usamos a leitura local.`,
          ...(Array.isArray(alternativa.avisos) ? alternativa.avisos : [])
        ]
      };
    }
  }

  const alternativa = await local();
  return { ...alternativa, fonte: 'local', oficial: false };
}

/** Tempo livre antes de cada leitura: conexão nova entra uma por volta do servidor, e uma volta só não basta. */
const PAUSA_ENTRE_LEITURAS_MS = 5;
let leituraAnterior = Promise.resolve();

/**
 * Lê o texto do CNIS, um envio por vez. A leitura ocupa o servidor enquanto roda; sem a fila, envios
 * simultâneos no teto do texto rodariam colados, e as outras requisições esperariam a soma deles.
 */
function lerTextoDoCnis(texto) {
  const leitura = leituraAnterior.then(() => new Promise(resolve => setTimeout(resolve, PAUSA_ENTRE_LEITURAS_MS))).then(() => {
    try {
      return parseCnisExtrato(texto, { origem: 'texto' });
    } catch {
      return { modo: 'texto-simples', ...parseCnisText(texto) };
    }
  });
  leituraAnterior = leitura.catch(() => {});
  return leitura;
}

export async function analisarEntradaCnis(body, ocr, deps = {}) {
  const analisarPdf = deps.analisarPdfCnis || analisarPdfCnis;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new CivelError('Envie um arquivo (PDF/XLSX/CSV/TXT) ou o texto do CNIS.');
  }
  const arquivo = String(body.filename || '').toLowerCase();
  if (body.base64 && arquivo.endsWith('.pdf')) {
    const bytes = Buffer.from(String(body.base64), 'base64');
    const analise = await analisarPdf(bytes);
    if (analise.modoRecomendado === 'texto') {
      const extrato = parseCnisExtrato(analise.texto, { origem: 'texto' });
      return { modo: 'texto', pdf: { paginas: analise.totalPages, qualidade: analise.qualidade.metricas }, ...extrato };
    }
    if (body.ocr === true) {
      if (!(await ocr.disponivel())) {
        throw Object.assign(new CnisOcrError('OCR indisponível no servidor: instale tesseract-ocr, tesseract-ocr-por e poppler-utils para ler PDFs sem camada de texto.'), { statusCode: 503 });
      }
      const reconhecido = await ocr.reconhecer(bytes);
      const extrato = parseCnisExtrato(reconhecido.texto, { origem: 'ocr' });
      return { modo: 'ocr', pdf: { paginas: reconhecido.paginas, dpi: reconhecido.dpi }, ...extrato };
    }
    return {
      modo: 'ocr-necessario',
      precisaOcr: true,
      pdf: { paginas: analise.totalPages, qualidade: analise.qualidade.metricas },
      motivos: analise.qualidade.motivos,
      avisos: ['Este PDF não tem camada de texto utilizável. Rode o OCR para extrair as competências ou use o texto colado.']
    };
  }
  if (body.base64 && /\.(xlsx|xls)$/.test(arquivo)) {
    return readCnisSpreadsheet({ base64: String(body.base64), filename: String(body.filename || '') }, deps.leitor);
  }
  if (typeof body.content === 'string' && body.content.trim()) {
    const [primeiraLinha] = body.content.slice(0, MAX_CABECALHO_CNIS).split('\n', 1);
    const cabecalhoNormalizado = normalizeBounded(primeiraLinha, 'NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (/competencia|remuneracao|salario|mes|valor/.test(cabecalhoNormalizado)) {
      return readCnisSpreadsheet({ content: body.content }, deps.leitor);
    }
    return lerTextoDoCnis(body.content);
  }
  if (typeof body.texto === 'string' && body.texto.trim()) {
    return lerTextoDoCnis(body.texto);
  }
  throw new CivelError('Envie um arquivo (PDF/XLSX/CSV/TXT) ou o texto do CNIS.');
}

function enforceRateLimit(windows, req, res) {
  const key = publicClientAddress(req) || 'local';
  const now = Date.now();
  pruneRateLimitWindows(windows, now, 60_000, 1000);
  const current = windows.get(key);
  const bucket = !current || now - current.startedAt >= 60_000 ? { startedAt: now, count: 0 } : current;
  bucket.count += 1;
  windows.set(key, bucket);
  if (bucket.count > 60) {
    res.setHeader?.('Retry-After', '60');
    throw Object.assign(new Error('Limite temporário de consultas de cálculo atingido.'), { statusCode: 429 });
  }
}
