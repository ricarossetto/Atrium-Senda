/**
 * Rodada 39B — redefinição do escritório: R39A-P3-03, P3-05 e P3-06.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos em diretório temporário.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { recoverInterruptedFactoryResets } from '../lib/workspaces/factory-reset-service.mjs';
import { PASSWORD, office } from './r39-office.mjs';

const logger = { warn() {}, error() {}, log() {} };

async function interrupted({ files = {}, manifest = {} }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'r39b-reset-'));
  const operation = path.join(root, '.factory-reset', 'ws-r39', 'operacao');
  await mkdir(operation, { recursive: true });
  await mkdir(path.join(root, 'workspaces', 'ws-r39'), { recursive: true });
  await writeFile(path.join(root, 'workspaces', 'ws-r39', 'app-state.json'), 'dados-atuais');
  if (manifest) await writeFile(path.join(operation, 'manifest.json'), JSON.stringify({ status: 'running', workspaceId: 'ws-r39', isDefaultWorkspace: false, movedEntries: [], ...manifest }));
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(operation, name), content);
  let restoredIdentity = 0;
  return {
    root, operation,
    current: () => readFile(path.join(root, 'workspaces', 'ws-r39', 'app-state.json'), 'utf8'),
    identity: () => restoredIdentity,
    recover: () => recoverInterruptedFactoryResets({ dataDirectory: root, logger, securityAdapter: { restorePersistedFactoryResetIdentitySnapshot: async () => { restoredIdentity += 1; } } }),
    end: () => rm(root, { recursive: true, force: true })
  };
}

test('R39A-P3-05: a cópia da identidade sai na recuperação e a pasta inteira, na partida seguinte', async () => {
  const scenario = await interrupted({ files: { 'identity-snapshot.json': 'identidade-sintetica', 'app-state.json': 'dados-originais' }, manifest: { movedEntries: ['app-state.json'] } });
  try {
    assert.deepEqual(await scenario.recover(), { recovered: 1, discarded: 0 });
    assert.equal(await scenario.current(), 'dados-originais');
    assert.equal(existsSync(path.join(scenario.operation, 'identity-snapshot.json')), false, 'dado de identidade não fica no disco');
    assert.deepEqual(await scenario.recover(), { recovered: 0, discarded: 0 });
    assert.equal(existsSync(path.join(scenario.root, '.factory-reset')), false);
    assert.equal(await scenario.current(), 'dados-originais');
    assert.equal(scenario.identity(), 1, 'a identidade não é restaurada duas vezes');
  } finally {
    await scenario.end();
  }
});

test('R39A-P3-05: pasta deixada por versão anterior, já recuperada, também é removida', async () => {
  const scenario = await interrupted({ files: { 'identity-snapshot.json': 'identidade-sintetica' }, manifest: { status: 'recovered_after_interruption' } });
  try {
    await scenario.recover();
    assert.equal(existsSync(path.join(scenario.root, '.factory-reset')), false);
    assert.equal(scenario.identity(), 0);
  } finally {
    await scenario.end();
  }
});

test('R39A-P3-06: queda antes de mover qualquer dado descarta a operação e não impede a partida', async () => {
  for (const setup of [{}, { files: { 'identity-snapshot.json.tmp-ab12': 'parcial' } }, { manifest: null, files: { 'manifest.json.tmp-ab12': 'parcial' } }]) {
    const scenario = await interrupted(setup);
    try {
      const result = await scenario.recover();
      assert.equal(result.recovered, 0);
      assert.equal(await scenario.current(), 'dados-atuais', 'os dados do escritório ficam como estavam');
      assert.equal(existsSync(path.join(scenario.root, '.factory-reset')), false);
      assert.equal(scenario.identity(), 0);
    } finally {
      await scenario.end();
    }
  }
});

test('R39A-P3-06: com dados movidos e sem a identidade, a partida continua bloqueada para recuperação manual', async () => {
  for (const setup of [
    { files: { 'app-state.json': 'dados-originais' }, manifest: { movedEntries: ['app-state.json'] } },
    { files: { 'app-state.json': 'dados-originais' } },
    { manifest: { movedEntries: ['app-state.json'] } }
  ]) {
    const scenario = await interrupted(setup);
    try {
      await assert.rejects(scenario.recover, error => error.code === 'RESET_RECOVERY_REQUIRED' && /identidade ausente/.test(error.message));
      assert.ok(existsSync(path.join(scenario.operation, 'manifest.json')), 'nada é apagado');
    } finally {
      await scenario.end();
    }
  }
});

test('R39A-P3-03 e P3-06: o servidor parte após a queda, e a redefinição remove os relatos de erro só deste escritório', async () => {
  const context = await office();
  try {
    const report = await context.post('/api/system/error-report', { scope: 'tela', message: 'SENTINELA-RELATO-R39', details: 'detalhe sintético' });
    assert.equal(report.status, 200, await report.clone().text());
    const reportsFile = path.join(context.dataDirectory, 'system', 'error-reports.json');
    const stored = JSON.parse(await readFile(reportsFile, 'utf8'));
    const workspaceId = stored.reports[0].workspaceId;
    assert.match(JSON.stringify(stored), /SENTINELA-RELATO-R39/);
    stored.reports.push({ ...stored.reports[0], code: 'ATR-OUTRO', message: 'RELATO-DE-OUTRO-ESCRITORIO', workspaceId: 'ws-outro' });
    await writeFile(reportsFile, JSON.stringify(stored));

    // Queda entre o manifesto e a identidade: antes, o servidor não partia mais.
    await context.stop();
    const operation = path.join(context.dataDirectory, '.factory-reset', workspaceId, 'interrompida');
    await mkdir(operation, { recursive: true });
    await writeFile(path.join(operation, 'manifest.json'), JSON.stringify({ status: 'running', workspaceId, isDefaultWorkspace: true, movedEntries: [] }));
    await context.start();
    await context.login();
    assert.equal(existsSync(operation), false);
    assert.deepEqual((await context.state()).state.contacts.map(item => item.id), ['contato-base']);

    const reset = await context.post('/api/admin/workspace/factory-reset', { workspaceId, password: PASSWORD, confirmationToken: 'ZERAR_ESCRITORIO' });
    assert.equal(reset.status, 200, await reset.clone().text());
    const after = await readFile(reportsFile, 'utf8');
    assert.doesNotMatch(after, /SENTINELA-RELATO-R39/);
    assert.match(after, /RELATO-DE-OUTRO-ESCRITORIO/, 'relato de outro escritório fica');
  } finally {
    await context.end();
  }
});
