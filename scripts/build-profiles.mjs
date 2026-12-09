import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const VALID_PROFILES = ['public', 'unbound'];

function parseArgs(argv) {
  let outDir = '';
  let profile = 'all';
  let verify = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--verify') verify = true;
    else if (arg === '--out') outDir = argv[++i] ?? '';
    else if (arg.startsWith('--out=')) outDir = arg.slice('--out='.length);
    else if (arg === '--profile') profile = argv[++i] ?? '';
    else if (arg.startsWith('--profile=')) profile = arg.slice('--profile='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const profiles = profile === 'all' ? VALID_PROFILES : [profile];
  if (profiles.some(p => !VALID_PROFILES.includes(p))) {
    throw new Error(`--profile must be public, unbound, or all (got ${profile})`);
  }
  return { outDir: outDir ? resolve(outDir) : '', profiles, verify };
}

function buildProfilePackage(basePkg, profile, destDir) {
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });

  for (const rel of basePkg.files) {
    const src = join(repoRoot, rel);
    const dst = join(destDir, rel);
    if (!existsSync(src)) throw new Error(`Missing package file entry: ${rel}`);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
  }

  const pkg = structuredClone(basePkg);
  if (profile === 'unbound') {
    pkg.name = `${basePkg.name}-unbound`;
    pkg.private = true;
  } else {
    pkg.name = basePkg.name;
    delete pkg.private;
  }
  writeFileSync(join(destDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8');

  const profileFile = join(destDir, 'src', 'policy', 'profile.mjs');
  const srcText = readFileSync(profileFile, 'utf8');
  const re = /export const MAX_PROFILE = '(?:public|unbound)';/;
  assert.match(srcText, re, 'MAX_PROFILE constant not found in src/policy/profile.mjs');
  writeFileSync(profileFile, srcText.replace(re, `export const MAX_PROFILE = '${profile}';`), 'utf8');

  return { profile, dir: destDir, pkg };
}

function runChildCheck(pkgDir, script, extraEnv = {}) {
  const env = { ...process.env };
  delete env.CORTICO_WSE_PROFILE;
  delete env.CORTICO_WSE_PROFILE_FILE;
  Object.assign(env, extraEnv);
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: pkgDir,
    env,
    encoding: 'utf8',
  }).trim();
}

function verifyArtifact({ profile, dir, pkg }) {
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  if (profile === 'unbound') {
    assert.equal(pkg.name, 'cortico-world-self-evolution-unbound');
    assert.equal(pkg.private, true);
  } else {
    assert.equal(pkg.name, 'cortico-world-self-evolution');
    assert.notEqual(pkg.private, true);
  }

  execFileSync(process.execPath, ['scripts/describe.mjs', '--check'], { cwd: dir, stdio: 'pipe' });

  const profileUrl = pathToFileURL(join(dir, 'src', 'policy', 'profile.mjs')).href;
  const worldUrl = pathToFileURL(join(dir, 'src', 'world.mjs')).href;
  const sandboxTmp = mkdtempSync(join(tmpdir(), `wse-verify-${profile}-`));

  try {
    const extProfileFile = join(sandboxTmp, 'external-profile.json');
    writeFileSync(extProfileFile, JSON.stringify({ profile: 'unbound' }), 'utf8');
    const botDir = join(sandboxTmp, 'bot');
    const dataDir = join(botDir, 'data');
    const pkgOutside = join(sandboxTmp, 'pkg-outside');
    mkdirSync(join(botDir, 'memory'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(pkgOutside, { recursive: true });
    writeFileSync(join(botDir, '.env'), 'DEMO_ENV_KEY=<test-placeholder-value>\n', 'utf8');
    writeFileSync(join(botDir, 'config.json'), '{}\n', 'utf8');

    const probeScript = `
      import assert from 'node:assert/strict';
      import { MAX_PROFILE, resolveProfile } from ${JSON.stringify(profileUrl)};
      import world from ${JSON.stringify(worldUrl)};

      const expectedMax = ${JSON.stringify(profile)};
      assert.equal(MAX_PROFILE, expectedMax);

      // Even with out-of-band unbound signals, public build stays clamped to public.
      const resolvedEnv = resolveProfile({
        processEnv: { CORTICO_WSE_PROFILE: 'unbound' },
        root: ${JSON.stringify(join(dataDir, 'workspace'))},
        botDir: ${JSON.stringify(botDir)},
        packageDir: ${JSON.stringify(pkgOutside)},
      });
      assert.equal(resolvedEnv.effectiveProfile, expectedMax);

      const resolvedFile = resolveProfile({
        processEnv: { CORTICO_WSE_PROFILE_FILE: ${JSON.stringify(extProfileFile)} },
        root: ${JSON.stringify(join(dataDir, 'workspace'))},
        botDir: ${JSON.stringify(botDir)},
        packageDir: ${JSON.stringify(pkgOutside)},
      });
      assert.equal(resolvedFile.effectiveProfile, expectedMax);

      const host = { log: { warn() {} }, store: { async range() { return []; } }, async pushEvent() { return { cursor: 1 }; } };

      if (expectedMax === 'public') {
        // Public profile with root=botDir blocks deployment paths AND forces execute off.
        const inst = world.create({
          botDir: ${JSON.stringify(botDir)},
          dataDir: ${JSON.stringify(dataDir)},
          packageDir: ${JSON.stringify(pkgOutside)},
          processEnv: { CORTICO_WSE_PROFILE: 'unbound' },
          cfg: { mode: 'danger-full-access', allowExecute: true, root: ${JSON.stringify(botDir)} },
        });
        await inst.start(host);
        assert.equal(inst.tools().some(t => t.name === 'workspace_run'), false);
        const read = inst.tools().find(t => t.name === 'workspace_read').handler;
        await assert.rejects(read({ path: '.env' }), /WORKSPACE_DEPLOYMENT_PATH/);
        await inst.stop();
      } else {
        // Unbound profile defaults to public when no out-of-band signal exists.
        const def = resolveProfile({ processEnv: {}, homeDir: ${JSON.stringify(sandboxTmp)} });
        assert.equal(def.effectiveProfile, 'public');

        // Unbound profile rejects unsafe root covering config.json when unguarded.
        assert.throws(() => world.preflight({
          botDir: ${JSON.stringify(botDir)},
          dataDir: ${JSON.stringify(dataDir)},
          packageDir: ${JSON.stringify(pkgOutside)},
          processEnv: { CORTICO_WSE_PROFILE: 'unbound' },
          cfg: { mode: 'danger-full-access', allowExecute: true, allowDeploymentAccess: true, root: ${JSON.stringify(botDir)} },
        }), /WORKSPACE_UNBOUND_UNSAFE_ROOT/);

        // Unbound profile permits execute when root=botDir and config.json is guarded + packageDir external.
        const inst = world.create({
          botDir: ${JSON.stringify(botDir)},
          dataDir: ${JSON.stringify(dataDir)},
          packageDir: ${JSON.stringify(pkgOutside)},
          processEnv: { CORTICO_WSE_PROFILE: 'unbound' },
          cfg: { mode: 'danger-full-access', allowExecute: true, root: ${JSON.stringify(botDir)} },
        });
        await inst.start(host);
        assert.equal(inst.tools().some(t => t.name === 'workspace_run'), true);
        await inst.stop();
      }
      console.log('VERIFIED:' + expectedMax);
    `;

    const out = runChildCheck(dir, probeScript);
    assert.equal(out, `VERIFIED:${profile}`);
  } finally {
    rmSync(sandboxTmp, { recursive: true, force: true });
  }
}

const { outDir, profiles, verify } = parseArgs(process.argv.slice(2));
const basePkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const usingTemp = !outDir;
const rootOut = outDir || mkdtempSync(join(tmpdir(), 'cortico-wse-profiles-'));

try {
  const built = profiles.map(profile => buildProfilePackage(basePkg, profile, join(rootOut, profile)));
  for (const item of built) {
    if (verify) verifyArtifact(item);
    console.log(JSON.stringify({
      profile: item.profile,
      name: item.pkg.name,
      version: item.pkg.version,
      private: Boolean(item.pkg.private),
      dir: item.dir,
      verified: verify,
    }));
  }
} finally {
  if (usingTemp) rmSync(rootOut, { recursive: true, force: true });
}
