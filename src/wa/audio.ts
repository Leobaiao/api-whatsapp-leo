import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type FfmpegRunner = (inputPath: string, outputPath: string) => Promise<void>;

const defaultFfmpegRunner: FfmpegRunner = async (inputPath, outputPath) => {
  await execFileAsync('ffmpeg', [
    '-y',
    '-i',
    inputPath,
    '-vn',
    '-c:a',
    'libopus',
    '-b:a',
    '32k',
    '-ar',
    '48000',
    '-ac',
    '1',
    '-f',
    'ogg',
    outputPath,
  ]);
};

/**
 * Converte qualquer áudio de entrada (MP3, WAV, M4A, etc.) para OGG/Opus compatível com WhatsApp PTT (UC-17).
 */
export async function convertToOggOpus(
  inputBuffer: Buffer,
  runner: FfmpegRunner = defaultFfmpegRunner
): Promise<Buffer> {
  const id = crypto.randomUUID();
  const inputPath = path.join(os.tmpdir(), `wa-in-${id}`);
  const outputPath = path.join(os.tmpdir(), `wa-out-${id}.ogg`);

  try {
    await fs.writeFile(inputPath, inputBuffer);
    await runner(inputPath, outputPath);
    return await fs.readFile(outputPath);
  } finally {
    await fs.unlink(inputPath).catch(() => undefined);
    await fs.unlink(outputPath).catch(() => undefined);
  }
}
