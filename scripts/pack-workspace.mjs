#!/usr/bin/env node
// Builds a linkable directory and an offline npm archive. No installs, network
// requests or writes into an existing deployment are part of packaging.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const packages = resolve(here, '../packages');
const workspace = join(packages, 'cortico-world-self-evolution');
const operator = join(packages, 'cortico-world-dynamic-operator');
const read = file => readFileSync(file, 'utf8');
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const entry = `import { createCombinedProfile } from './src/world.mjs';
export default createCombinedProfile();
`;

function manifest() {
  const ws = JSON.parse(read(join(workspace, 'package.json')));
  const op = JSON.parse(read(join(operator, 'package.json')));
  for (const source of [ws, op]) {
    if (source.cortico.api !== 6 || source.license !== ws.license || Object.keys(source.dependencies ?? {}).length) {
      throw new Error(`Review packaging requirements for ${source.name}`);
    }
  }
  const zh = { displayName: '工作区与按需算子', description: '一个工作区 World 提供宿主工具和按需算子目录。' };
  const en = { displayName: 'Workspace & on-demand Worlds', description: 'One workspace World for host tools and on-demand operators.' };
  const { scripts, ...base } = ws;
  return {
    ...base,
    name: 'cortico-world-workspace-operator',
    private: true,
    description: zh.description,
    repository: { ...ws.repository, directory: 'scripts/workspace-profile' },
    main: './index.mjs',
    exports: { '.': './index.mjs', './package.json': './package.json' },
    files: [...ws.files, 'index.mjs'],
    components: { [ws.name]: ws.version, [op.name]: op.version },
    cortico: {
      ...ws.cortico,
      displayName: zh.displayName, locales: { zh, en },
      tags: [...new Set([...ws.cortico.tags, ...op.cortico.tags])],
      webUiClient: op.cortico.webUiClient, webUiStyle: op.cortico.webUiStyle,
    },
  };
}

function npmPack(dir) {
  const args = ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', '..'];
  // All arguments are fixed. Windows distributes npm as a command file.
  const [cmd, argv] = process.platform === 'win32'
    ? ['cmd.exe', ['/d', '/s', '/c', 'npm', ...args]]
    : ['npm', args];
  const [result] = JSON.parse(execFileSync(cmd, argv, { cwd: dir, encoding: 'utf8' }));
  return result;
}

export async function packWorkspace(destination) {
  if (!destination) throw new Error('Usage: node scripts/pack-workspace.mjs <new-output-directory>');
  const root = resolve(destination);
  execFileSync(process.execPath, [join(workspace, 'scripts/sync-operator.mjs'), '--check']);
  const pkg = manifest();
  const dir = join(root, pkg.name);
  mkdirSync(dirname(root), { recursive: true });
  mkdirSync(root); // Refuse to replace a user's previous build or linked package.
  try {
    mkdirSync(dir);
    const copy = (from, to) => cpSync(from, to, { recursive: true, filter: path => !path.endsWith('.DS_Store') });
    for (const part of pkg.files) {
      if (!['README.md', 'describe.json', 'package.json', 'index.mjs'].includes(part)) {
        copy(join(workspace, part), join(dir, part));
      }
    }
    copy(join(here, 'workspace-profile/README.md'), join(dir, 'README.md'));
    writeFileSync(join(dir, 'index.mjs'), entry);
    writeJson(join(dir, 'package.json'), pkg);
    const content = read(join(dir, 'PROFILE_PROMPT.md'));
    const { default: def } = await import(pathToFileURL(join(dir, 'index.mjs')));
    const prompts = [{ key: `worlds.${def.id}.envPrompt`, role: 'envPrompt', title: def.label, content }];
    writeJson(join(dir, 'describe.json'), { ...def.describe, prompts });
    const result = npmPack(dir);
    return { dir, archive: join(root, result.filename), integrity: result.integrity, size: result.size };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await packWorkspace(process.argv[2]), null, 2));
}
