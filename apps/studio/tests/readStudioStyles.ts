import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** styles.css が束ねる順番のまま @import を展開した全文。CSS の中身を調べるテストはこれを読む。 */
export function readStudioStyles(): string {
  // jsdom 環境の URL は node:fs が受け付けないため、先にパスへ変換する。
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const read = (path: string): string => readFileSync(join(src, path), 'utf8');
  return read('styles.css').replace(
    /^@import '\.\/(.+?)';$/gm,
    (_statement, path: string) => read(path),
  );
}
