// 生成带时分与字母后缀的插件版本号: YYYY.M.D.HHMM<Letter>
// 例: 2026.12.29.2031A、2026.12.29.2031B
// 用法:
//   node scripts/version.mjs                 # 只打印当前时间对应版本
//   node scripts/version.mjs --set           # 写入 plugin.json / package.json(后缀默认 A)
//   node scripts/version.mjs --set --letter=B
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let letter = 'A';
let set = false;
for (const a of args) {
  if (a === '--set') set = true;
  else if (a.startsWith('--letter=')) letter = a.slice('--letter='.length);
  else if (/^[A-Za-z]$/.test(a)) letter = a;
}
letter = String(letter || 'A').toUpperCase().replace(/[^A-Z]/g, '') || 'A';

const now = new Date();
const pad = n => String(n).padStart(2, '0');
const version = `${now.getFullYear()}.${now.getMonth() + 1}.${now.getDate()}.${pad(now.getHours())}${pad(now.getMinutes())}${letter}`;

if (set) {
  for (const f of ['plugin.json', 'package.json']) {
    const file = path.join(root, f);
    const obj = JSON.parse(fs.readFileSync(file, 'utf-8'));
    obj.version = version;
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  }
}
console.log(version);
