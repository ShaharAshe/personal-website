// The real Exec for the health CLIs (check-site-health.ts, check-deps.ts). Each runner only passes commands from its
// own allow-list (commandRunner() in site-health.ts), with a secret-free env. Also the file reads both CLIs share for
// the node_modules check (readNodeModules(); the rule itself is nodeModulesState() in site-health.ts, unit-tested).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  type Exec,
  type LockPackages,
  type NodeModulesState,
  type PackageJson,
  nodeModulesState,
} from './site-health.ts';

export const ROOT = path.join(import.meta.dirname, '..', '..');

/** package-lock.json's `packages`, or null when it can't be read. Read only. */
export function readLockPackages(): LockPackages | null {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8')) as {
      packages?: LockPackages;
    };
    return lock.packages ?? null;
  } catch {
    return null;
  }
}

/** The working copy's node_modules against package.json and the lockfile. Reads files only; never runs npm. */
export function readNodeModules(pkg: PackageJson, lockPackages = readLockPackages()): NodeModulesState {
  const modules = path.join(ROOT, 'node_modules');
  return nodeModulesState(pkg, lockPackages, fs.existsSync(modules), (name) => {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8')) as {
        version?: unknown;
      };
      return typeof manifest.version === 'string' ? manifest.version : null;
    } catch {
      return null;
    }
  });
}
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
