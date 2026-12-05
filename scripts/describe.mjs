import { readFile, writeFile } from 'node:fs/promises';
import world from '../src/world.mjs';

const { promptDocs } = world.create({ cfg: world.defaults() }).webUi('zh');
const prompts = await Promise.all(promptDocs.filter(doc => doc.role === 'envPrompt').map(async ({ key, title, role, path }) => ({
  key, title, role, content: await readFile(path, 'utf8'),
})));
await writeFile(new URL('../describe.json', import.meta.url), JSON.stringify({ ...world.describe, prompts }, null, 2) + '\n');
