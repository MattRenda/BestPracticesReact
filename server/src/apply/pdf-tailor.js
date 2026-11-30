// Runs py/resume_pdf.py (PyMuPDF), which edits a developer's own resume PDF in place: same file, layout,
// fonts and design, new wording in the paragraphs HireMe is allowed to change. See that script for how.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'py', 'resume_pdf.py');

function run(args, input = null, { python = process.env.PYTHON || 'python3', timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [SCRIPT, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => (clearTimeout(timer), reject(e)));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`resume_pdf ${args[0]} failed: ${err.trim().split('\n').at(-1) || `exit ${code}`}`));
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error(`resume_pdf ${args[0]}: bad output`));
      }
    });
    child.stdin.end(input == null ? '' : JSON.stringify(input));
  });
}

/** The PDF's paragraphs: [{id, page, kind: 'para'|'bullet'|'list', locked, text, max_chars?}], and its full text. */
export const extractUnits = (pdfPath) => run(['extract', pdfPath]);
/** Writes outPath with the rewrites set in place: { applied: [id], skipped: [{id, reason}] }. */
export const applyRewrites = (pdfPath, outPath, rewrites) => run(['apply', pdfPath, outPath], rewrites);
/** A JPEG picture of the first page. */
export const previewPdf = (pdfPath, jpgPath) => run(['preview', pdfPath, jpgPath]);
/** A picture of a resume (screenshot or photo) as a one-page PDF: cropped to the page, with a text layer read from it. */
export const pdfFromImage = (imagePath, pdfPath) => run(['from-image', imagePath, pdfPath], null, { timeoutMs: 90_000 });

/** 'png' | 'jpg' | 'webp' when the bytes are an image we can turn into a resume PDF, else ''. */
export function imageKind(buf) {
  if (buf.length < 12) return '';
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return '';
}
