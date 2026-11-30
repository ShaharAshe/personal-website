// The real Exec for the health CLIs (check-site-health.ts, check-deps.ts). Each runner only passes commands from its
// own allow-list (commandRunner() in site-health.ts), with a secret-free env.

import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Exec } from './site-health.ts';

export const ROOT = path.join(import.meta.dirname, '..', '..');
const MAX_OUTPUT = 32 * 1024 * 1024;

/** Runs a command without a shell (npm on Windows is npm.cmd, which needs one; its arguments are fixed strings). */
export const exec: Exec = (command, args, { env, timeoutMs }) =>
  new Promise((resolve) => {
    const viaShell = process.platform === 'win32' && command === 'npm';
    const child = viaShell
      ? spawn([command, ...args].join(' '), { cwd: ROOT, env, shell: true, windowsHide: true, stdio: 'pipe' })
      : spawn(command, args, { cwd: ROOT, env, windowsHide: true, stdio: 'pipe' });
    child.stdin.end();
    let stdout = '';
    let stderr = '';
    let error: string | undefined;
    const timer = setTimeout(() => {
      error = `timed out after ${timeoutMs / 1000} s`;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8');
    });
    child.on('error', (spawnError) => {
      error ??= spawnError.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ...(error === undefined ? {} : { error }) });
    });
  });
