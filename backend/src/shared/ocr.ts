import { access, mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import { createWorker, type Worker as TesseractWorker } from 'tesseract.js';
import { franc } from 'franc';
import { config } from '../config/env.js';
import { logger } from '../core/logger.js';

/**
 * Text recognition for scans and photos, shared by the document OCR worker and the form builder.
 *
 * Pages are read with OCR_LANGS (English and Amharic together by default). The earlier approach read with English first and guessed
 * the language from the result, which never worked for Amharic: English reads Ge'ez script as noise, so the guess was noise too.
 */

// franc (ISO 639-3) to tesseract language codes, for scripts OCR_LANGS does not already cover.
const FRANC_TO_TESSERACT: Record<string, string> = {
  eng: 'eng',
  amh: 'amh',
  fra: 'fra',
  deu: 'deu',
  spa: 'spa',
  por: 'por',
  ara: 'ara',
  zho: 'chi_sim',
  jpn: 'jpn',
  kor: 'kor',
};

export interface Recognised {
  text: string;
  confidence: number;
}

/**
 * Put a language file where tesseract looks for it. The library downloads one itself when it is missing, but the CDN refuses its
 * downloader (HTTP 403, seen 2026-12-27), so a machine with no cached file could not read any scan. Node's own fetch is accepted.
 */
async function ensureLanguageData(lang: string): Promise<void> {
  const file = path.join(config.OCR_DATA_DIR, `${lang}.traineddata`);
  try {
    await access(file);
    return;
  } catch {
    // Not there yet.
  }
  const url = `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0_best_int/${lang}.traineddata.gz`;
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`could not download the ${lang} recognition data: HTTP ${res.status} from ${url}`);
  const data = gunzipSync(Buffer.from(await res.arrayBuffer()));
  await mkdir(config.OCR_DATA_DIR, { recursive: true });
  // Written aside and renamed, so a download cut off half way is never left behind as a usable-looking file.
  await writeFile(`${file}.${process.pid}.partial`, data);
  await rename(`${file}.${process.pid}.partial`, file);
}

async function openWorker(langs: string[]): Promise<TesseractWorker> {
  for (const lang of langs) await ensureLanguageData(lang);
  return new Promise((resolve, reject) => {
    // Without errorHandler the library throws from inside a message handler, which no try/catch can reach: the whole worker process
    // exits. Its own createWorker promise also never settles when loading fails, so the handler is what rejects.
    createWorker(langs, undefined, {
      cachePath: config.OCR_DATA_DIR,
      errorHandler: (err: unknown) => reject(new Error(`text recognition failed: ${String(err)}`)),
    }).then(resolve, reject);
  });
}

/** A reader that keeps one tesseract worker for as many pages as it is given. Call close() when done. */
export function createRecogniser(): { read(image: Buffer): Promise<Recognised>; close(): Promise<void> } {
  const baseLangs = config.OCR_LANGS.split('+');
  let base: TesseractWorker | null = null;

  return {
    async read(image: Buffer): Promise<Recognised> {
      // Greyscale only. Stretching contrast and sharpening, as done before, turns the grain of a mostly blank scanned page into specks
      // that are then read as letters: an Amharic scan came out 0% right after 90 seconds, against 86% in 4 seconds without them.
      const processed = await sharp(image).grayscale().toBuffer();
      base ??= await openWorker(baseLangs);
      const first = (await base.recognize(processed)).data;
      const guess = first.text.length < 20 ? undefined : FRANC_TO_TESSERACT[franc(first.text, { minLength: 10 })];
      if (!guess || baseLangs.includes(guess)) return { text: first.text, confidence: first.confidence };
      try {
        const other = await openWorker([guess]);
        try {
          const second = (await other.recognize(processed)).data;
          return { text: second.text, confidence: second.confidence };
        } finally {
          await other.terminate();
        }
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : err, lang: guess }, '[ocr] detected language unavailable, keeping first pass');
        return { text: first.text, confidence: first.confidence };
      }
    },
    async close(): Promise<void> {
      await base?.terminate();
      base = null;
    },
  };
}

/** The text of one image, or '' when it cannot be read. */
export async function ocrImage(buffer: Buffer): Promise<string> {
  const reader = createRecogniser();
  try {
    return (await reader.read(buffer)).text;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err }, '[ocr] OCR processing failed');
    return '';
  } finally {
    await reader.close();
  }
}
