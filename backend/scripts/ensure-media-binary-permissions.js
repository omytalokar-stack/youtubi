import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveBinary } from '@involvex/yt-dlp';
import ffprobeInstaller from '@ffprobe-installer/ffprobe';
import ffmpegStaticPath from 'ffmpeg-static';

const execFileAsync = promisify(execFile);

export async function ensureExecutable(filePath, platform = process.platform) {
  if (platform === 'win32' || !path.isAbsolute(filePath)) return;

  const { mode } = await fs.stat(filePath);
  const executableMode = mode | 0o111;
  if (executableMode !== mode) await fs.chmod(filePath, executableMode);
}

export async function ensureMediaBinaryPermissions(platform = process.platform) {
  const binaries = [
    ['yt-dlp', resolveBinary().path],
    ['FFmpeg', ffmpegStaticPath],
    ['ffprobe', ffprobeInstaller.path]
  ];
  for (const [name, binary] of binaries) {
    if (!binary || !path.isAbsolute(binary)) {
      throw new Error(`Bundled ${name} executable is unavailable for ${platform}-${process.arch}.`);
    }
    await ensureExecutable(binary, platform);
  }
}

export async function updateYtDlpBinary(platform = process.platform) {
  if (platform === 'win32') return;
  const binaryPath = resolveBinary().path;
  const { stdout, stderr } = await execFileAsync(binaryPath, ['--update'], {
    timeout: 120_000,
    maxBuffer: 1024 * 1024
  });
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
}

export async function prepareMediaBinaries(platform = process.platform) {
  await ensureMediaBinaryPermissions(platform);
  await updateYtDlpBinary(platform);
  await ensureExecutable(resolveBinary().path, platform);
}

const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (scriptPath === fileURLToPath(import.meta.url)) {
  prepareMediaBinaries().catch((error) => {
    console.error(`Could not prepare bundled media tools: ${error.message}`);
    process.exitCode = 1;
  });
}
