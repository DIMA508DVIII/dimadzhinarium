import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

function scriptOf(file) {
  const html = readFileSync(join(SRC, file), 'utf8');
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, `в ${file} нет <script>`);
  return { html, script: m[1] };
}

for (const file of ['client.html', 'admin.html', 'screen.html', 'viewer.html']) {
  test(`HTML ${file}: скрипт синтаксически корректен`, () => {
    const { script } = scriptOf(file);
    // Важно: ошибка синтаксиса (например, дубль имени paintTimer) молча ломает всю страницу.
    // new Function здесь — только компиляция собственного статического файла репозитория (не исполняется).
    assert.doesNotThrow(() => new Function(script), `${file}: синтаксическая ошибка в <script>`);
  });

  test(`HTML ${file}: все id из $('…')/getElementById есть в разметке`, () => {
    const { html, script } = scriptOf(file);
    const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    const used = new Set([
      ...[...script.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]),
      ...[...script.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]),
    ]);
    const missing = [...used].filter((id) => !ids.has(id));
    assert.deepEqual(missing, [], `в ${file} нет элементов: ${missing.join(', ')}`);
  });
}
