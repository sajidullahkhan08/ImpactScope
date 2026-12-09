import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  describeInterpreter,
  isWindowsStoreStub,
  pythonInterpreterCandidates,
  splitCommandLine
} from '../../analysis/pythonInterpreter';

describe('Python interpreter resolution', () => {
  it('parses a configured command with arguments without invoking a shell', () => {
    assert.deepEqual(splitCommandLine('py -3'), { command: 'py', args: ['-3'] });
    assert.deepEqual(splitCommandLine('  python3   -u '), { command: 'python3', args: ['-u'] });
    assert.deepEqual(splitCommandLine('"C:\\Program Files\\Python\\python.exe" -u'), {
      command: 'C:\\Program Files\\Python\\python.exe',
      args: ['-u']
    });
    assert.equal(splitCommandLine('   '), undefined);
  });

  it('keeps the configured interpreter first and deduplicates candidates', () => {
    const candidates = pythonInterpreterCandidates('py -3');
    assert.deepEqual(candidates[0], { command: 'py', args: ['-3'] });
    assert.equal(describeInterpreter(candidates[0]!), 'py -3');
    const keys = candidates.map(candidate => `${candidate.command}\u0000${candidate.args.join('\u0000')}`);
    assert.equal(new Set(keys).size, keys.length, 'candidate list must not repeat an interpreter');
  });

  it('recognizes the Microsoft Store alias only on Windows', () => {
    const storeNotice = {
      stdout: '',
      stderr: 'Python was not found; run without arguments to install from the Microsoft Store',
      exitCode: 9009
    };
    assert.equal(isWindowsStoreStub(storeNotice), process.platform === 'win32');
    assert.equal(isWindowsStoreStub({ stdout: 'ok', stderr: '', exitCode: 0 }), false);
  });
});
