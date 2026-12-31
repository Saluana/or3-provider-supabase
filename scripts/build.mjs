// Nuxt resolves host aliases and compiles Vue components in the consuming app.
import { mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
process.chdir(fileURLToPath(new URL('../', import.meta.url)));
rmSync('dist', { recursive: true, force: true });
for (const file of readdirSync('src', { recursive: true })) {
    if (!/\.(ts|vue)$/.test(file)) continue;
    const source = readFileSync('src/' + file, 'utf8');
    const target = 'dist/' + (file === 'module.ts' ? 'module.mjs' : file.replace(/\.ts$/, '.js'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.endsWith('.ts') ? stripTypeScriptTypes(source) : source);
}
