import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBinary } from '@involvex/yt-dlp';
import ffprobeInstaller from '@ffprobe-installer/ffprobe';
import ffmpegStaticPath from 'ffmpeg-static';

export async function ensureExecutable(filePath, platform = process.platform) {
  if (platform === 'win32' || !path.isAbsolute(filePath)) return;

  const { mode } = await fs.stat(filePath);
  const executableMode = mode | 0o111;
  if (executableMode !== mode) await fs.chmod(filePath, executableMode);
}

export async function ensureMediaBinaryPermissions(platform = process.platform) {
  if (platform === 'win32') return;

  const binaries = new Set([
    resolveBinary().path,
    ffmpegStaticPath,
    ffprobeInstaller.path
  ].filter((filePath) => filePath && path.isAbsolute(filePath)));

  for (const binary of binaries) await ensureExecutable(binary, platform);
}

const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (scriptPath === fileURLToPath(import.meta.url)) {
  ensureMediaBinaryPermissions().catch((error) => {
    console.error(`Could not set executable permissions on bundled media tools: ${error.message}`);
    process.exitCode = 1;
  });
}
