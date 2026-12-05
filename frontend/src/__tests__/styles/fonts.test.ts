import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';
import { MONO_FONT_FACE, MONO_FONT_STACK } from '../../utils/fonts';

// #656: Firn ships its typefaces. Left to the system, Linux fell back to
// Helvetica and Courier clones whose metrics sat labels 1.5-2.5px high.
const srcDir = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(srcDir, path), 'utf8');
const tokens = read('styles/tokens.css');

function customProperty(name: string): string {
  const match = tokens.match(new RegExp(`${name}:\\s*([^;]+);`));
  if (!match) throw new Error(`${name} not found in tokens.css`);
  return match[1].trim();
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe('bundled fonts', () => {
  it('names the bundled faces first in both stacks', () => {
    expect(customProperty('--font-ui')).toMatch(/^'Geist Variable',/);
    expect(customProperty('--font-mono')).toMatch(new RegExp(`^'${MONO_FONT_FACE}',`));
  });

  it('keeps the xterm stack equal to --font-mono', () => {
    expect(customProperty('--font-mono')).toBe(MONO_FONT_STACK);
  });

  it('loads every face from entry.ts, which both windows pass through', () => {
    const entry = read('entry.ts');
    for (const file of [
      '@fontsource-variable/geist/index.css',
      '@fontsource-variable/geist/wght-italic.css',
      '@fontsource-variable/jetbrains-mono/index.css',
      '@fontsource-variable/jetbrains-mono/wght-italic.css',
    ]) {
      expect(entry).toContain(`import '${file}';`);
    }
  });

  it('leaves no component naming its own font stack', () => {
    // A family list outside the tokens bypasses the bundled faces on any
    // system that has one of its names installed (SF Mono on a Mac).
    const offenders = filesUnder(resolve(srcDir, 'components'))
      .filter((path) => /\.(css|ts|tsx)$/.test(path))
      .flatMap((path) =>
        readFileSync(path, 'utf8')
          .split('\n')
          .map((line, i) => ({ line: line.trim(), at: `${relative(srcDir, path)}:${i + 1}` }))
          .filter(({ line }) => {
            const css = line.match(/^font-family:\s*([^;]+);/);
            if (css) return !/^(var\(--font-(ui|mono)\b|inherit$)/.test(css[1].trim());
            const js = line.match(/fontFamily\s*[:=]\s*(['"`])(.*?)\1/);
            return js ? !/^var\(--font-(ui|mono)\)$/.test(js[2]) : false;
          })
      )
      .map(({ at, line }) => `${at}  ${line}`);
    expect(offenders).toEqual([]);
  });
});
