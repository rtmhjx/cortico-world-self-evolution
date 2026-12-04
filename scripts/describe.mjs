import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import world from '../src/world.mjs';

const pkgDir = fileURLToPath(new URL('..', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'cortico-describe-'));

try {
  const botDir = join(scratch, 'deployment');
  const dataDir = join(botDir, 'data');
  await mkdir(dataDir, { recursive: true });
  const instance = world.create({
    id: world.id,
    cfg: world.defaults(),
    timezone: 'Asia/Shanghai',
    botName: 'Cortico',
    botDir,
    packageDir: pkgDir,
    dataDir,
    repoRoot: pkgDir,
    secret: () => '',
    storeSecret: () => {},
    persist: () => {},
    restart: async () => {},
  });

  const docs = (instance.webUi?.('zh')?.promptDocs ?? []).filter(doc => doc.role === 'envPrompt');
  const seen = new Set();
  const prompts = [];
  for (const doc of docs) {
    if (seen.has(doc.key) || !existsSync(doc.path)) continue;
    seen.add(doc.key);
    prompts.push({
      key: doc.key,
      title: doc.title,
      ...(doc.role ? { role: doc.role } : {}),
      content: await readFile(doc.path, 'utf8'),
    });
  }

  const payload = {
    tools: [...world.describe.tools],
    events: [...world.describe.events],
    ...(prompts.length ? { prompts } : {}),
  };

  await writeFile(new URL('../describe.json', import.meta.url), JSON.stringify(payload, null, 2) + '\n');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
