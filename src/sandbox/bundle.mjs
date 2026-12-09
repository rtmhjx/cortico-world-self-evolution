import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { normalizeSpawnEnv } from '../runtime/env.mjs';
import { isInside } from '../runtime/paths.mjs';
import { redactSecrets } from '../runtime/redact.mjs';
import { findExecutable } from '../runtime/subagent-adapters.mjs';

const execFileAsync = promisify(execFile);
const MAX_REPORT_BYTES = 64 * 1024;
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const sha256Buf = buf => createHash('sha256').update(buf).digest('hex');

function makeGitEnv(processEnv = process.env) {
  return normalizeSpawnEnv(processEnv, undefined, {
    stripGit: true,
    extra: {
      LC_ALL: 'C',
      LANG: 'C.UTF-8',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_SYSTEM: devNull,
      GIT_ATTR_NOSYSTEM: '1',
    },
  });
}

async function runGit(gitExe, cwd, args, gitEnv) {
  const { stdout = '' } = await execFileAsync(
    gitExe,
    [
      '--no-optional-locks',
      '-c', `core.hooksPath=${devNull}`,
      '-c', 'core.fsmonitor=false',
      '-c', 'diff.external=false',
      ...args,
    ],
    { cwd, env: gitEnv, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 20_000 },
  );
  return String(stdout);
}

async function hasSymlinkSegment(rootDir, relPath) {
  const parts = String(relPath).split(/[\\/]+/).filter(Boolean);
  let cur = rootDir;
  for (const part of parts) {
    cur = join(cur, part);
    const st = await lstat(cur).catch(() => null);
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

async function assertNoSymlinksRecursive(targetPath) {
  const st = await lstat(targetPath).catch(() => null);
  if (!st) return;
  if (st.isSymbolicLink()) {
    throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: symlink inside git metadata (${targetPath})`);
  }
  if (st.isDirectory()) {
    const entries = await readdir(targetPath, { withFileTypes: true });
    for (const entry of entries) {
      await assertNoSymlinksRecursive(join(targetPath, entry.name));
    }
  }
}

async function withCleanGitContext(realWork, baselineGitDir, fn, gitEnv) {
  const srcGitDir = baselineGitDir || join(realWork, '.git');
  const srcStat = await lstat(srcGitDir).catch(() => null);
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: git metadata directory is missing or symlinked');
  }
  if (!baselineGitDir) {
    for (const sub of ['HEAD', 'refs', 'packed-refs', 'objects']) {
      await assertNoSymlinksRecursive(join(srcGitDir, sub));
    }
    const altStat = await lstat(join(srcGitDir, 'objects', 'info', 'alternates')).catch(() => null);
    if (altStat) {
      throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: git alternates are forbidden in untrusted lane');
    }
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), 'cortico-bundle-git-'));
  const cleanGitDir = join(tmpRoot, 'git');
  const tmpIndex = join(tmpRoot, 'index');
  try {
    await mkdir(cleanGitDir, { recursive: true, mode: 0o700 });
    const cleanConfig = [
      '[core]',
      '\trepositoryformatversion = 0',
      '\tfilemode = true',
      '\tbare = false',
      `\thooksPath = ${devNull}`,
      '\tfsmonitor = false',
      '\tautocrlf = false',
      '[diff]',
      '\texternal = false',
      '',
    ].join('\n');
    await writeFile(join(cleanGitDir, 'config'), cleanConfig, { mode: 0o600 });
    for (const entry of ['HEAD', 'refs', 'packed-refs']) {
      const srcEntry = join(srcGitDir, entry);
      const st = await lstat(srcEntry).catch(() => null);
      if (st) {
        await cp(srcEntry, join(cleanGitDir, entry), { recursive: true, dereference: false });
      }
    }
    const isolatedEnv = {
      ...gitEnv,
      GIT_DIR: cleanGitDir,
      GIT_OBJECT_DIRECTORY: join(srcGitDir, 'objects'),
      GIT_WORK_TREE: realWork,
      GIT_INDEX_FILE: tmpIndex,
    };
    return await fn(isolatedEnv);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export function buildManifestCore({
  version = 1,
  laneId,
  createdAt,
  baseCommit,
  engine,
  tier,
  isolation,
  isTrueSandbox,
  network,
  files = [],
  artifacts = [],
  patchSha256,
  evidenceSha256,
}) {
  return {
    version,
    laneId,
    createdAt,
    baseCommit,
    engine,
    tier,
    isolation,
    isTrueSandbox: Boolean(isTrueSandbox),
    network,
    files: files.map(f => ({ path: f.path, status: f.status, sha256: f.sha256 ?? null })),
    artifacts: artifacts.map(a => ({ path: a.path, sha256: a.sha256 })),
    patchSha256,
    evidenceSha256,
  };
}

export function computeBundleHash({ manifestCore, patchBytes, evidenceBytes }) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify(manifestCore));
  hash.update('\n');
  hash.update(patchBytes);
  hash.update('\n');
  hash.update(evidenceBytes);
  return hash.digest('hex');
}

async function listArtifactsRecursive(rootDir, currentDir = rootDir, out = []) {
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(err => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    const st = await lstat(full);
    if (st.isSymbolicLink()) {
      throw new Error(`WORKSPACE_LANE_UNSAFE_ARTIFACT: symlink inside bundle artifacts (${entry.name})`);
    }
    if (st.isDirectory()) {
      await listArtifactsRecursive(rootDir, full, out);
    } else if (st.isFile()) {
      const rel = relative(rootDir, full).split(sep).join('/');
      out.push({ path: rel, fullPath: full });
    }
  }
  return out;
}

async function readSandboxSelfReports(workDir, explicitReports = [], secretValues = []) {
  const reports = [];
  for (const item of explicitReports) {
    if (item && typeof item === 'object') {
      reports.push({
        source: String(item.source || 'inline'),
        content: redactSecrets(typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? item), secretValues).slice(0, MAX_REPORT_BYTES),
      });
    }
  }
  const candidatePath = join(workDir, '.cortico-lane-report.json');
  const st = await lstat(candidatePath).catch(() => null);
  if (st && !st.isSymbolicLink() && st.isFile() && st.size <= MAX_REPORT_BYTES) {
    const raw = await readFile(candidatePath, 'utf8').catch(() => null);
    if (raw !== null) {
      reports.push({ source: '.cortico-lane-report.json', content: redactSecrets(raw, secretValues) });
    }
  }
  return reports;
}

export async function generateLaneBundle({
  laneDir,
  workDir,
  baselineGitDir,
  laneId,
  baseCommit,
  engineInfo,
  hostEvidence = {},
  sandboxReports = [],
  exportedArtifacts = [],
  processEnv = process.env,
  secretValues = [],
  createdAt = new Date().toISOString(),
} = {}) {
  const bundleDir = join(laneDir, 'bundle');
  const artifactsDir = join(bundleDir, 'artifacts');
  await rm(bundleDir, { recursive: true, force: true });
  await mkdir(artifactsDir, { recursive: true, mode: 0o700 });

  const realWork = await realpath(workDir);
  const gitEnv = makeGitEnv(processEnv);
  const gitExe = await findExecutable('git', gitEnv, false);
  if (!gitExe) throw new Error('WORKSPACE_SANDBOX_GIT_REQUIRED: git binary is required to build lane bundle');

  const { patchText, statusZ, shortstat } = await withCleanGitContext(realWork, baselineGitDir, async isolatedEnv => {
    const hasHead = await runGit(gitExe, realWork, ['rev-parse', '--verify', '--quiet', 'HEAD'], isolatedEnv)
      .then(out => out.trim(), () => '');
    const baseRef = hasHead ? 'HEAD' : EMPTY_TREE_HASH;
    if (hasHead) {
      await runGit(gitExe, realWork, ['read-tree', 'HEAD'], isolatedEnv);
    }
    await runGit(gitExe, realWork, ['add', '-A', '--', '.'], isolatedEnv);
    const [pText, sZ, sStat] = await Promise.all([
      runGit(gitExe, realWork, ['diff', '--cached', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', baseRef], isolatedEnv),
      runGit(gitExe, realWork, ['diff', '--cached', '--name-status', '-z', '--no-renames', baseRef], isolatedEnv),
      runGit(gitExe, realWork, ['diff', '--cached', '--shortstat', '--no-renames', baseRef], isolatedEnv),
    ]);
    return { patchText: pText, statusZ: sZ, shortstat: sStat };
  }, gitEnv);

  const tokens = statusZ.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const relPath = tokens[i + 1].split(sep).join('/');
    let fileHash = null;
    if (status !== 'D') {
      const target = resolve(realWork, relPath);
      if (isInside(realWork, target)) {
        const st = await lstat(target).catch(() => null);
        if (st?.isSymbolicLink()) {
          fileHash = `symlink:${sha256Buf(Buffer.from(await readlink(target), 'utf8'))}`;
        } else if (st?.isFile() && !(await hasSymlinkSegment(realWork, relPath))) {
          const realParent = await realpath(dirname(target)).catch(() => null);
          if (realParent && isInside(realWork, realParent)) {
            fileHash = sha256Buf(await readFile(target));
          }
        }
      }
    }
    files.push({ path: relPath, status, sha256: fileHash });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));

  const artifacts = [];
  for (const item of exportedArtifacts) {
    const relSrc = typeof item === 'string' ? item : item?.path;
    const relOut = typeof item === 'string' ? item : (item?.name || item?.path);
    if (!relSrc || !relOut || relSrc.includes('\0') || relOut.includes('\0') || isAbsolute(relSrc) || isAbsolute(relOut)) continue;
    const srcParts = relSrc.split(/[\\/]+/).filter(Boolean);
    const outParts = relOut.split(/[\\/]+/).filter(Boolean);
    if (srcParts.includes('..') || outParts.includes('..') || srcParts.some(s => s.toLowerCase() === '.git') || outParts.some(s => s.toLowerCase() === '.git')) {
      continue;
    }
    const src = resolve(realWork, relSrc);
    const dst = resolve(artifactsDir, relOut);
    if (!isInside(realWork, src) || !isInside(artifactsDir, dst)) continue;
    if (await hasSymlinkSegment(realWork, relSrc)) continue;
    const realSrcParent = await realpath(dirname(src)).catch(() => null);
    if (!realSrcParent || !isInside(realWork, realSrcParent)) continue;
    const st = await lstat(src).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    if (await hasSymlinkSegment(artifactsDir, relOut)) continue;
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst);
    artifacts.push({ path: relative(artifactsDir, dst).split(sep).join('/'), sha256: sha256Buf(await readFile(dst)) });
  }
  artifacts.sort((a, b) => a.path.localeCompare(b.path));

  const reports = await readSandboxSelfReports(realWork, sandboxReports, secretValues);
  const evidence = {
    hostVerified: {
      trusted: true,
      engine: engineInfo.engine,
      tier: engineInfo.tier,
      isolation: engineInfo.isolation,
      isTrueSandbox: Boolean(engineInfo.isTrueSandbox),
      network: hostEvidence.network ?? 'none',
      ...(hostEvidence.rlimitApplied && {
        rlimitApplied: true,
        rlimitMethod: hostEvidence.rlimitMethod ?? null,
        rlimits: hostEvidence.rlimits ?? null,
      }),
      exitCode: hostEvidence.exitCode ?? null,
      signal: hostEvidence.signal ?? null,
      timedOut: Boolean(hostEvidence.timedOut),
      stdoutTail: redactSecrets(hostEvidence.stdoutTail ?? '', secretValues),
      stderrTail: redactSecrets(hostEvidence.stderrTail ?? '', secretValues),
      durationMs: hostEvidence.durationMs ?? 0,
      startedAt: hostEvidence.startedAt ?? null,
      endedAt: hostEvidence.endedAt ?? null,
    },
    sandboxReported: {
      trusted: false,
      note: 'Self-reported by sandboxed code; untrusted unless independently verified by host.',
      reports,
    },
  };

  const patchBytes = Buffer.from(patchText, 'utf8');
  const evidenceText = JSON.stringify(evidence, null, 2) + '\n';
  const evidenceBytes = Buffer.from(evidenceText, 'utf8');
  const patchSha256 = sha256Buf(patchBytes);
  const evidenceSha256 = sha256Buf(evidenceBytes);

  const manifestCore = buildManifestCore({
    laneId,
    createdAt,
    baseCommit,
    engine: engineInfo.engine,
    tier: engineInfo.tier,
    isolation: engineInfo.isolation,
    isTrueSandbox: engineInfo.isTrueSandbox,
    network: hostEvidence.network ?? 'none',
    files,
    artifacts,
    patchSha256,
    evidenceSha256,
  });
  const bundleHash = computeBundleHash({ manifestCore, patchBytes, evidenceBytes });
  const manifest = { ...manifestCore, bundleHash };

  await writeFile(join(bundleDir, 'patch.diff'), patchBytes, { mode: 0o600 });
  await writeFile(join(bundleDir, 'evidence.json'), evidenceBytes, { mode: 0o600 });
  await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });

  const changedFiles = files.map(f => f.path);
  return {
    bundleDir,
    manifest,
    evidence,
    patchText,
    patchSummary: {
      changedFiles,
      changedFileCount: changedFiles.length,
      diffShortstat: shortstat.trim(),
      patchSha256,
    },
  };
}

export async function inspectLaneBundle({ laneDir, bundleDir } = {}) {
  const targetBundleDir = bundleDir ?? join(laneDir, 'bundle');
  const bStat = await lstat(targetBundleDir).catch(err => {
    if (err?.code === 'ENOENT') throw new Error(`WORKSPACE_LANE_BUNDLE_NOT_FOUND: ${targetBundleDir}`);
    throw err;
  });
  if (bStat.isSymbolicLink() || !bStat.isDirectory()) {
    throw new Error('WORKSPACE_LANE_HASH_MISMATCH: bundle directory is invalid or a symlink');
  }

  const BUNDLE_FILE_CAPS = {
    'manifest.json': 1 * 1024 * 1024,
    'evidence.json': 2 * 1024 * 1024,
    'patch.diff': 16 * 1024 * 1024,
  };
  for (const name of ['manifest.json', 'patch.diff', 'evidence.json']) {
    const p = join(targetBundleDir, name);
    const st = await lstat(p).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`WORKSPACE_LANE_HASH_MISMATCH: bundle file ${name} missing or symlinked`);
    }
    if (st.size > BUNDLE_FILE_CAPS[name]) {
      throw new Error(`WORKSPACE_LANE_BUNDLE_TOO_LARGE: bundle file ${name} exceeds ${BUNDLE_FILE_CAPS[name]} bytes`);
    }
  }

  const [manifestRaw, patchBytes, evidenceBytes] = await Promise.all([
    readFile(join(targetBundleDir, 'manifest.json'), 'utf8'),
    readFile(join(targetBundleDir, 'patch.diff')),
    readFile(join(targetBundleDir, 'evidence.json')),
  ]);
  const manifest = JSON.parse(manifestRaw);
  const evidence = JSON.parse(evidenceBytes.toString('utf8'));
  const patchText = patchBytes.toString('utf8');

  const actualPatchSha = sha256Buf(patchBytes);
  const actualEvidenceSha = sha256Buf(evidenceBytes);

  const actualArtifacts = await listArtifactsRecursive(join(targetBundleDir, 'artifacts'));
  const expectedArtifacts = Array.isArray(manifest.artifacts) ? manifest.artifacts : [];
  let artifactsValid = actualArtifacts.length === expectedArtifacts.length;
  if (artifactsValid) {
    const byPath = new Map(expectedArtifacts.map(a => [a.path, a.sha256]));
    for (const item of actualArtifacts) {
      const actualSha = sha256Buf(await readFile(item.fullPath));
      if (byPath.get(item.path) !== actualSha) {
        artifactsValid = false;
        break;
      }
    }
  }

  const core = buildManifestCore(manifest);
  const recomputedBundleHash = computeBundleHash({ manifestCore: core, patchBytes, evidenceBytes });
  let mismatchReason = null;
  if (actualPatchSha !== manifest.patchSha256) mismatchReason = 'patch.diff sha256 mismatch';
  else if (actualEvidenceSha !== manifest.evidenceSha256) mismatchReason = 'evidence.json sha256 mismatch';
  else if (!artifactsValid) mismatchReason = 'bundle artifacts tampered or mismatched';
  else if (recomputedBundleHash !== manifest.bundleHash) mismatchReason = 'manifest bundleHash mismatch';

  return {
    bundleDir: targetBundleDir,
    valid: mismatchReason === null,
    mismatchReason,
    recomputedBundleHash,
    recordedBundleHash: manifest.bundleHash,
    manifest,
    evidence,
    patchText,
  };
}
