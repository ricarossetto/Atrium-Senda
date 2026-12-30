#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { hmacIdentifier } from '../lib/judicial-intelligence/security/blocked-identifiers-scanner.mjs';
import { runPrivacyAudit } from '../lib/judicial-intelligence/security/privacy-audit.mjs';
import { renderMarkdown, exitCodeFor, parseFailOn } from '../lib/judicial-intelligence/security/report.mjs';

const args = process.argv.slice(2);

// Aceita `--nome=valor` e `--nome valor`. Opção sem valor é erro, nunca o padrão.
function readOption(name, fallback = null) {
  const index = args.findIndex(arg => arg === `--${name}` || arg.startsWith(`--${name}=`));
  if (index < 0) return fallback;
  const value = args[index].includes('=') ? args[index].slice(name.length + 3) : args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Informe um valor para --${name}.`);
  return value;
}

// `--hash-identifiers`: lê um identificador por linha da entrada padrão e devolve os
// itens da lista externa (ATRIUM_PRIVACY_BLOCKLIST_FILE), sem repetir o valor lido.
async function printBlocklistEntries() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const entries = input.split(/\r?\n/).map(line => line.replace(/\D/g, '')).filter(Boolean)
    .map((digits, index) => ({ id: `bloqueado-${index + 1}`, length: digits.length, hmac: hmacIdentifier(digits, process.env.ATRIUM_PRIVACY_HMAC_KEY) }));
  process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
}

async function main() {
  if (args.includes('--hash-identifiers')) return printBlocklistEntries();
  const rootDir = path.resolve(readOption('root', process.cwd()));
  const failOn = parseFailOn(readOption('fail-on', 'never'));
  const markdownPath = readOption('markdown', null);
  const includeDynamic = args.includes('--dynamic');
  const report = await runPrivacyAudit({ rootDir, includeDynamic });

  if (markdownPath) {
    const target = path.resolve(markdownPath);
    await writeFile(target, renderMarkdown(report), 'utf8');
    process.stderr.write(`Relatório Markdown gravado em ${target}\n`);
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const code = exitCodeFor(report, { failOn });
  if (code !== 0) {
    process.stderr.write(`Achados iguais ou acima de ${failOn.toUpperCase()} encontrados; falhando conforme --fail-on.\n`);
  }
  process.exit(code);
}

main().catch(error => {
  process.stderr.write(`Falha na auditoria de privacidade: ${error?.message ?? error}\n`);
  process.exit(2);
});
