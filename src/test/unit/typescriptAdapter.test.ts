import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { TypeScriptAdapter } from '../../analysis/adapters/typescriptAdapter';

describe('TypeScript adapter tsconfig handling', () => {
  it('honours project baseUrl and path aliases when resolving imports', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'impactscope-tsconfig-'));
    try {
      await fs.mkdir(path.join(root, 'src'), { recursive: true });
      await fs.mkdir(path.join(root, 'lib'), { recursive: true });
      await fs.writeFile(
        path.join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2020',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            baseUrl: '.',
            paths: { '@lib/*': ['lib/*'] }
          },
          include: ['src', 'lib']
        }),
        'utf8'
      );
      const main = path.join(root, 'src', 'main.ts');
      const util = path.join(root, 'lib', 'util.ts');
      await fs.writeFile(main, "import { add } from '@lib/util';\nconsole.log(add(1, 2));\n", 'utf8');
      await fs.writeFile(util, 'export function add(a: number, b: number): number { return a + b; }\n', 'utf8');

      const result = await new TypeScriptAdapter().analyzeProject({
        projectRoot: root,
        files: [main, util],
        maxNodes: 200
      });

      const imports = result.edges.filter(edge => edge.type === 'IMPORTS');
      assert.ok(
        imports.some(edge => edge.source === 'file:src/main.ts' && edge.target === 'file:lib/util.ts'),
        `alias import was not resolved: ${imports.map(edge => `${edge.source}->${edge.target}`).join(', ')}`
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
