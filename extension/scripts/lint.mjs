// Syntax-checks every .js/.mjs file in the extension using `node --check`,
// which parses ES modules correctly because package.json sets type: module.
import { readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else if (/\.(js|mjs)$/.test(entry)) out.push(path);
  }
  return out;
}

let failures = 0;
for (const file of walk(root)) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    console.log(`ok    ${file.replace(root + '/', '')}`);
  } catch (err) {
    failures += 1;
    console.error(`FAIL  ${file.replace(root + '/', '')}`);
    console.error(String(err.stderr || err.message).slice(0, 1000));
  }
}
if (failures) {
  console.error(`${failures} file(s) failed syntax check`);
  process.exit(1);
}
console.log('all files pass syntax check');
