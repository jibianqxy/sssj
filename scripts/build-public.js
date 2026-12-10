// 生成自包含单文件版 public/index.html：
// 把 style.css / app.js 内联进页面，公网网关（如需 sharecode 鉴权）下
// 不再发出任何额外静态资源请求，避免 403 白屏。
// 每次 deploy 前执行：node scripts/build-public.js
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pub = join(root, 'public');
let html = readFileSync(join(pub, 'index.src.html'), 'utf8');
const css = readFileSync(join(pub, 'style.css'), 'utf8');
const js = readFileSync(join(pub, 'app.js'), 'utf8');

if (!html.includes('index.src.html marker') && !html.includes('<!-- BUILT FROM index.src.html -->')) {
  html = '<!-- BUILT FROM index.src.html · 由 scripts/build-public.js 生成，勿直接编辑 -->\n' + html;
}
// 注意：replace 的替换串若是字符串，`$'`/`$&`/`$$` 等是特殊模式；
// app.js 里存在 `'$'`、`'¥'` 等字面量，必须用函数形式替换避免被展开。
html = html.replace('<link rel="stylesheet" href="style.css">', () => `<style>\n${css}\n</style>`);
html = html.replace('<script src="app.js"></script>', () => `<script>\n${js}\n</script>`);

writeFileSync(join(pub, 'index.html'), html);
console.log('built public/index.html:', html.length, 'bytes (css/js inlined)');
