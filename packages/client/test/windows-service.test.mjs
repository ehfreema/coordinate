import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildWindowsLauncherVbs,
  buildWindowsRunnerCmd,
  runtimeBaseDir,
  uninstallService,
  windowsRunnerPaths,
  WINDOWS_TASK_NAME,
} from '../dist/cli/service.js';

const HOME = 'C:\\Users\\haydn';

describe('windows service files', () => {
  test('runner cmd sets the env file, cd, and logs both streams', () => {
    const cmd = buildWindowsRunnerCmd({
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
      clientEntry: 'C:\\Users\\haydn\\AppData\\Local\\coordinate\\runtime\\0.1.2\\dist\\index.js',
      envFile: 'C:\\Users\\haydn\\.config\\t3-board\\client.env',
      logFile: 'C:\\Users\\haydn\\AppData\\Local\\coordinate\\client.log',
      workingDir: 'C:\\Users\\haydn\\AppData\\Local\\coordinate\\runtime\\0.1.2',
    });
    assert.match(cmd, /^@echo off\r\n/);
    assert.match(cmd, /cd \/d "C:\\Users\\haydn\\AppData\\Local\\coordinate\\runtime\\0\.1\.2"/);
    assert.match(cmd, /set "BOARD_ENV_FILE=C:\\Users\\haydn\\\.config\\t3-board\\client\.env"/);
    assert.match(cmd, /"C:\\Program Files\\nodejs\\node\.exe" ".*dist\\index\.js" >> ".*client\.log" 2>&1/);
    // CRLF only: a bare LF would break cmd.exe line handling.
    assert.ok(!/[^\r]\n/.test(cmd), 'runner must use CRLF line endings');
  });

  test('vbs launcher runs the cmd hidden (window style 0, not waited on)', () => {
    const vbs = buildWindowsLauncherVbs('C:\\Users\\haydn\\AppData\\Local\\coordinate\\client.cmd');
    assert.match(vbs, /CreateObject\("WScript\.Shell"\)/);
    assert.match(vbs, /sh\.Run """C:\\Users\\haydn\\AppData\\Local\\coordinate\\client\.cmd""", 0, False/);
  });

  test('runner paths live under LOCALAPPDATA when provided', () => {
    const p = windowsRunnerPaths(HOME, 'D:\\Profiles\\haydn\\AppData\\Local');
    assert.equal(windowPath(p.cmd), 'D:\\Profiles\\haydn\\AppData\\Local\\coordinate\\client.cmd');
    assert.equal(windowPath(p.vbs), 'D:\\Profiles\\haydn\\AppData\\Local\\coordinate\\client.vbs');
    assert.equal(windowPath(p.log), 'D:\\Profiles\\haydn\\AppData\\Local\\coordinate\\client.log');
  });

  test('runtime copies go under LOCALAPPDATA on win32, dotfiles elsewhere', () => {
    assert.equal(windowPath(runtimeBaseDir(HOME, 'win32')), windowPath(`${HOME}\\AppData\\Local\\coordinate\\runtime`));
    assert.equal(runtimeBaseDir('/home/haydn', 'linux'), '/home/haydn/.local/share/coordinate/runtime');
  });

  test('uninstall stops and deletes the scheduled task and runner files', async () => {
    const home = mkdtempSync(join(tmpdir(), 'coordinate-win-'));
    const calls = [];
    try {
      const runner = windowsRunnerPaths(home);
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(runner.dir, { recursive: true });
      writeFileSync(runner.cmd, '@echo off\r\n');
      writeFileSync(runner.vbs, "' vbs\r\n");

      const result = await uninstallService({
        home,
        platform: 'win32',
        uid: 0,
        run: async (command, args) => {
          calls.push([command, ...args].join(' '));
          return { status: 'ok', output: '' };
        },
        log: () => {},
      });

      assert.deepEqual(calls, [
        `schtasks /End /TN ${WINDOWS_TASK_NAME}`,
        `schtasks /Delete /TN ${WINDOWS_TASK_NAME} /F`,
      ]);
      assert.equal(existsSync(runner.cmd), false);
      assert.equal(existsSync(runner.vbs), false);
      assert.ok(result.removed.includes(runner.cmd));
      assert.ok(result.removed.includes(runner.vbs));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** Compare Windows paths regardless of how node:path joins them on this host. */
function windowPath(value) {
  return value.replace(/\//g, '\\');
}
