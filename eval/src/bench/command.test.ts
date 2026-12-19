import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { parseVariants, registerBenchCommand } from './command.js';

describe('parseVariants', () => {
  it('defaults to the current instructions', () => {
    expect(parseVariants([], '/eval/instructions')).toEqual([{ name: 'current', path: '/eval/instructions' }]);
  });

  it('reads name=path', () => {
    expect(parseVariants(['slim=/tmp/slim'], '/d')).toEqual([{ name: 'slim', path: '/tmp/slim' }]);
  });

  it.each(['slim', '=x', 'slim=', 'a b=x'])('rejects "%s"', (spec) => {
    expect(() => parseVariants([spec], '/d')).toThrow('name=path');
  });
});

describe('registerBenchCommand', () => {
  it('adds bench with a repeat option', () => {
    const program = new Command();
    registerBenchCommand(program, '/eval');
    const bench = program.commands.find((c) => c.name() === 'bench');
    expect(bench?.options.map((o) => o.long)).toEqual(
      expect.arrayContaining(['--variant', '--repeat', '--task', '--model', '--allow-unsandboxed'])
    );
  });
});
