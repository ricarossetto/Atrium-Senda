import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export class CnisOcrError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CnisOcrError';
  }
}

const execFileAsync = promisify(execFile);
const DEFAULT_MAX_PAGINA_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 150 * 1024 * 1024;
const HARD_MAX_DPI = 300;
const HARD_MAX_PAGINAS = 80;

export function createCnisOcr({
  execFileImpl = execFileAsync,
  pdftoppm = 'pdftoppm',
  tesseract = 'tesseract',
  idioma = 'por',
  dpi = 150,
  maxPaginas = 25,
  maxPaginaBytes = DEFAULT_MAX_PAGINA_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  timeouts = { raster: 180_000, ocr: 180_000 }
} = {}) {
  const safeDpi = Math.min(HARD_MAX_DPI, Math.max(72, Number(dpi) || 150));
  const safeMaxPaginas = Math.min(HARD_MAX_PAGINAS, Math.max(1, Number(maxPaginas) || 25));
  const safeMaxPaginaBytes = Math.max(1024, Number(maxPaginaBytes) || DEFAULT_MAX_PAGINA_BYTES);
  const safeMaxTotalBytes = Math.max(safeMaxPaginaBytes, Number(maxTotalBytes) || DEFAULT_MAX_TOTAL_BYTES);

  async function disponivel() {
    try {
      await execFileImpl(tesseract, ['--version'], { timeout: 20_000 });
      await execFileImpl(pdftoppm, ['-v'], { timeout: 20_000 });
      return true;
    } catch (error) {
      return false;
    }
  }

  async function reconhecer(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (!bytes || bytes.length === 0) throw new CnisOcrError('PDF vazio para OCR.');
    const dir = await mkdtemp(path.join(tmpdir(), 'atrium-cnis-ocr-'));
    try {
      const pdfPath = path.join(dir, 'extrato.pdf');
      await writeFile(pdfPath, Buffer.from(bytes), { mode: 0o600 });
      const prefixo = path.join(dir, 'pagina');
      try {
        await execFileImpl(pdftoppm, ['-r', String(safeDpi), '-gray', '-png', '-f', '1', '-l', String(safeMaxPaginas + 1), pdfPath, prefixo], {
          timeout: timeouts.raster,
          maxBuffer: 10 * 1024 * 1024
        });
      } catch (error) {
        throw new CnisOcrError(`Falha ao rasterizar o PDF para OCR: ${error.message}. Verifique se o poppler-utils está instalado no servidor.`);
      }
      const paginas = (await readdir(dir))
        .filter(nome => nome.startsWith('pagina') && nome.endsWith('.png'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (paginas.length === 0) throw new CnisOcrError('Nenhuma página foi renderizada para OCR.');
      if (paginas.length > safeMaxPaginas) throw new CnisOcrError(`PDF excede ${safeMaxPaginas} páginas para OCR; divida o documento.`);
      let totalBytes = 0;
      for (const pagina of paginas) {
        const info = await stat(path.join(dir, pagina));
        if (info.size > safeMaxPaginaBytes) {
          throw new CnisOcrError(`A página rasterizada ${pagina} excede o limite de tamanho permitido para OCR.`);
        }
        totalBytes += info.size;
        if (totalBytes > safeMaxTotalBytes) {
          throw new CnisOcrError('O volume total das imagens rasterizadas excede o limite permitido para OCR; divida o documento.');
        }
      }
      const textos = [];
      for (const pagina of paginas) {
        try {
          const { stdout } = await execFileImpl(tesseract, [path.join(dir, pagina), 'stdout', '-l', idioma, '--psm', '6'], {
            timeout: timeouts.ocr,
            maxBuffer: 20 * 1024 * 1024
          });
          textos.push(String(stdout ?? ''));
        } catch (error) {
          throw new CnisOcrError(`Falha no OCR da página ${pagina}: ${error.message}. Verifique se o tesseract e o idioma "${idioma}" estão instalados no servidor.`);
        }
      }
      return {
        texto: textos.join('\n'),
        paginas: paginas.length,
        idioma,
        dpi: safeDpi,
        avisos: [
          'Leitura por OCR: confira cada competência e remuneração antes de aplicar.',
          'Dígitos podem variar na leitura por OCR; a conferência humana é obrigatória.'
        ]
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return { disponivel, reconhecer };
}
