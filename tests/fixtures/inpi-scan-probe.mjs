// Preload de teste: registra se o sync acionou o scanner INPI, sem executar Python nem rede.
import './omni-network.mjs';
import { appendFileSync } from 'node:fs';
import { InpiService } from '../../lib/inpi/inpi-service.mjs';

InpiService.prototype.runScan = async function runSyntheticInpiScan() {
  const target = process.env.ATRIUM_INPI_SCAN_PROBE;
  if (target) appendFileSync(target, `${new Date().toISOString()}\n`);
  return {
    ok: true,
    skipped: false,
    added: 0,
    totalMatches: 0,
    syncedToIntimations: 0,
    newIntimations: [],
    message: 'Varredura INPI sintética de teste.'
  };
};
