/**
 * Rodada 78B — P4-R78A-02: sanitizeDocumentFilename remove zero-width/bidi/BOM.
 * Fixtures estritamente sintéticas.
 */
import assert from 'node:assert/strict';
import { sanitizeDocumentFilename } from '../lib/documents/document-service.mjs';

const stripForbidden = value => !/[\u200b-\u200d\u2060\ufeff\u202a-\u202e\u2066-\u2069]/.test(value);

const stored = sanitizeDocumentFilename('nome\u200b\u202e\ufeff.pdf');
assert.equal(stripForbidden(stored), true, `nome sanitizado ainda contém invisível/bidi: ${JSON.stringify(stored)}`);
assert.ok(stored.endsWith('.pdf'), 'extensão preservada');
for (const ch of ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u202e', '\u2066', '\u200e']) {
  assert.equal(sanitizeDocumentFilename(`contrato${ch}final.pdf`).includes(ch), false, `caractere ${ch.codePointAt(0).toString(16)} removido`);
}
assert.equal(sanitizeDocumentFilename('Petição ﬁnal.pdf'), 'Petição final.pdf', 'nome legítimo com ligadura preservado');
assert.equal(sanitizeDocumentFilename('../../segredo?.pdf'), 'segredo-.pdf', 'comportamento existente preservado');
assert.equal(sanitizeDocumentFilename('CON'), 'documento-CON', 'nome reservado do Windows preservado');
console.log('[PASS] P4-R78A-02: nome de documento sem zero-width/bidi/BOM e nomes legítimos preservados.');
