#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { deploymentGuardPaths } from '../src/config.mjs';
import { createPolicy } from '../src/policy/index.mjs';
import {
  detectSandboxEngines,
  inspectLaneBundle,
  LaneManager,
  verifyAndApplyBundle,
} from '../src/sandbox/index.mjs';

function usage() {
  return [
    'cortico-wse - Human-only Sandbox Lane inspection, probe, Apply Gate & MCP stdio server CLI',
    '',
    'Usage:',
    '  cortico-wse sandbox probe [--json]',
    '  cortico-wse lane list [--data-dir <dir>] [--json]',
    '  cortico-wse lane inspect <laneId> [--data-dir <dir>] [--json]',
    '  cortico-wse lane apply <laneId> --approve-hash <bundleHash> --target <dir> [--data-dir <dir>] [--bot-dir <dir>] [--protected-paths <p1:p2>] [--confirm-protected] [--allow-mode-change] [--json]',
    '  cortico-wse lane discard <laneId> [--data-dir <dir>] [--force] [--json]',
    '  cortico-wse mcp --root <dir> [--data-dir <dir>] [--bot-dir <dir>] [--allow-deployment-access] [--profile public|unbound] [--mode workspace-write|read-only] [--execute] [--subagent] [--sandbox-only] [--sandbox-engine auto|podman|docker|bwrap|wsl-bwrap|weak] [--allow-weak-sandbox] [--allow-skills] [--no-skill-approval] [--max-wait-ms <ms>]',
  ].join('\n');
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') { flags.help = true; continue; }
    if (arg === '--json') { flags.json = true; continue; }
    if (arg === '--confirm-protected') { flags.confirmProtected = true; continue; }
    if (arg === '--allow-mode-change') { flags.allowModeChange = true; continue; }
    if (arg === '--force') { flags.force = true; continue; }
    if (arg === '--execute') { flags.execute = true; continue; }
    if (arg === '--subagent') { flags.subagent = true; continue; }
    if (arg === '--sandbox-only') { flags.sandboxOnly = true; continue; }
    if (arg === '--allow-weak-sandbox') { flags.allowWeakSandbox = true; continue; }
    if (arg === '--allow-skills') { flags.allowSkills = true; continue; }
    if (arg === '--no-skill-approval') { flags.noSkillApproval = true; continue; }
    if (arg === '--allow-deployment-access') { flags.allowDeploymentAccess = true; continue; }
    if (arg === '--non-interactive-test-approve') { flags.nonInteractiveTestApprove = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for --${key}`);
        flags[key] = next;
        i++;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

function resolveLanesDir(flags) {
  if (flags['lanes-dir']) return resolve(flags['lanes-dir']);
  const dataDir = flags['data-dir'] || process.env.CORTICO_DATA_DIR || join(process.cwd(), '.cortico-wse');
  return join(resolve(dataDir), 'lanes');
}

function printOutput(value, asJson, formatter) {
  if (asJson) {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  } else {
    process.stdout.write(formatter(value) + '\n');
  }
}

function formatProbe(res) {
  const lines = [
    `Platform: ${res.platform}`,
    `Strong OS Sandbox Available: ${res.strongAvailable ? 'YES' : 'NO'}`,
    `Recommended: ${res.recommended.engine} (Tier ${res.recommended.tier}, isolation=${res.recommended.isolation}, isTrueSandbox=${res.recommended.isTrueSandbox})`,
    '',
    'Engines:',
  ];
  for (const item of res.ordered) {
    lines.push(`  - ${item.engine} [Tier ${item.tier}]: ${item.available ? 'AVAILABLE' : 'UNAVAILABLE'} | isolation=${item.isolation} | trueSandbox=${item.isTrueSandbox}`);
    if (item.dockerGroupEquivalentToRoot) {
      lines.push('    warning: dockerGroupEquivalentToRoot=true (docker group equals host root)');
    }
    if (item.reason) lines.push(`    reason: ${item.reason}`);
    if (item.remediation) lines.push(`    remediation: ${item.remediation}`);
  }
  if (res.nativeAppContainer) {
    lines.push('', `Note: ${res.nativeAppContainer.note}`);
  }
  return lines.join('\n');
}

function formatLaneList(lanes) {
  if (!lanes.length) return 'No lanes found.';
  return lanes
    .map(l => `${l.laneId}  state=${l.state}  engine=${l.engine}(${l.tier}/${l.isolation})  files=${l.changedFileCount}  hash=${l.bundleHash || '-'}`)
    .join('\n');
}

function formatLaneInspect(status) {
  const lines = [
    `Lane: ${status.laneId}`,
    `State: ${status.state}`,
    `Engine: ${status.engine} (Tier ${status.tier}, isolation=${status.isolation}, isTrueSandbox=${status.isTrueSandbox}, network=${status.network})`,
    `Source Root: ${status.sourceRoot}`,
    `Bundle Hash: ${status.bundleHash || '(none)'} (valid=${status.bundleValid ?? false})`,
  ];
  if (status.hostVerified) {
    lines.push('', 'Host-Verified Evidence (trusted=true):');
    lines.push(`  exitCode=${status.hostVerified.exitCode} timedOut=${status.hostVerified.timedOut} durationMs=${status.hostVerified.durationMs}`);
    if (status.hostVerified.stdoutTail) lines.push(`  stdoutTail: ${status.hostVerified.stdoutTail.trim()}`);
    if (status.hostVerified.stderrTail) lines.push(`  stderrTail: ${status.hostVerified.stderrTail.trim()}`);
  }
  if (status.sandboxReported) {
    lines.push('', `Sandbox-Reported Summary (trusted=${status.sandboxReported.trusted}):`);
    lines.push(`  reports=${status.sandboxReported.reports?.length ?? 0}`);
  }
  if (status.files) {
    lines.push('', `Changed Files (${status.files.length}):`);
    for (const f of status.files) lines.push(`  ${f.status}  ${f.path}  sha256=${f.sha256 || 'null'}`);
  }
  if (status.applyCommand) {
    lines.push('', `Apply Command:\n  ${status.applyCommand}`);
  }
  return lines.join('\n');
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || positionals.length === 0) {
    process.stdout.write(usage() + '\n');
    return;
  }

  const [group, action, laneId] = positionals;
  if (group === 'mcp') {
    const { createMcpStdioServer } = await import('../src/mcp/stdio-server.mjs');
    let maxWaitMs;
    if (flags['max-wait-ms'] !== undefined) {
      const rawWait = String(flags['max-wait-ms']).trim();
      if (!/^\d+$/.test(rawWait)) throw new Error(`Invalid --max-wait-ms value: ${flags['max-wait-ms']}`);
      maxWaitMs = Number.parseInt(rawWait, 10);
    }
    const server = await createMcpStdioServer({
      root: flags.root,
      dataDir: flags['data-dir'],
      botDir: flags['bot-dir'],
      allowDeploymentAccess: Boolean(flags.allowDeploymentAccess),
      profile: flags.profile,
      mode: flags.mode,
      execute: Boolean(flags.execute),
      subagent: Boolean(flags.subagent),
      sandboxOnly: Boolean(flags.sandboxOnly),
      sandboxEngine: flags['sandbox-engine'],
      allowWeakSandbox: Boolean(flags.allowWeakSandbox),
      allowSkills: Boolean(flags.allowSkills),
      requireSkillApproval: !flags.noSkillApproval,
      ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
    });
    const onSignal = () => { void server.close({ abortFirst: true }); };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    await server.waitUntilClosed();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    return;
  }

  if (group === 'sandbox' && action === 'probe') {
    const probe = await detectSandboxEngines();
    printOutput(probe, flags.json, formatProbe);
    return;
  }

  if (group === 'lane') {
    const lanesDir = resolveLanesDir(flags);
    const manager = new LaneManager({ lanesDir });
    if (action === 'list') {
      const lanes = await manager.listLanes();
      printOutput(lanes, flags.json, formatLaneList);
      return;
    }
    if (action === 'inspect') {
      if (!laneId) throw new Error('laneId is required');
      const status = await manager.getLaneStatus(laneId);
      printOutput(status, flags.json, formatLaneInspect);
      return;
    }
    if (action === 'apply') {
      if (!laneId) throw new Error('laneId is required');
      const approvedBundleHash = flags['approve-hash'];
      const targetDir = flags.target;
      if (!approvedBundleHash) throw new Error('WORKSPACE_LANE_APPROVAL_REQUIRED: --approve-hash <bundleHash> is required');
      if (!targetDir) throw new Error('--target <dir> is required');

      // N-01: Require interactive TTY human confirmation by default so an agent
      // with host execute cannot silently self-approve a sandbox bundle in a script.
      if (!flags.nonInteractiveTestApprove) {
        if (!process.stdin.isTTY || !process.stderr.isTTY) {
          throw new Error(
            'WORKSPACE_LANE_INTERACTIVE_APPROVAL_REQUIRED: `cortico-wse lane apply` requires an interactive TTY for human confirmation (non-TTY scripted apply is refused).',
          );
        }
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
          const shortHash = approvedBundleHash.trim().slice(0, 12);
          const answer = (await rl.question(
            `Confirm applying lane ${laneId} (hash ${shortHash}...) to ${resolve(targetDir)}? Type "${shortHash}" to proceed: `,
          )).trim();
          if (answer !== shortHash && answer !== approvedBundleHash.trim()) {
            throw new Error('WORKSPACE_LANE_APPROVAL_REQUIRED: interactive human confirmation did not match bundleHash');
          }
        } finally {
          rl.close();
        }
      }

      const dataDir = flags['data-dir'] ? resolve(flags['data-dir']) : undefined;
      const resolvedTarget = resolve(targetDir);
      let botDir = flags['bot-dir'] ? resolve(flags['bot-dir']) : '';
      if (!botDir) {
        const looksLikeDeployment = dir =>
          Boolean(dir) && ['config.json', 'memory', 'providers', '.env'].some(f => existsSync(join(dir, f)));
        if (looksLikeDeployment(resolvedTarget)) botDir = resolvedTarget;
        else if (dataDir && looksLikeDeployment(dirname(dataDir))) botDir = dirname(dataDir);
      }
      const protectedPaths = typeof flags['protected-paths'] === 'string'
        ? flags['protected-paths'].split(delimiter).map(p => p.trim()).filter(Boolean).map(p => resolve(p))
        : [];
      const { guardedPaths, guardedExemptPaths } = deploymentGuardPaths({
        botDir,
        dataDir,
        packageDir: '',
        root: resolvedTarget,
        jobsDir: dataDir ? join(dataDir, 'workspace-jobs') : '',
      });
      const policy = createPolicy({
        root: resolvedTarget,
        botDir,
        permissions: ['read', 'write'],
        protectedPaths,
        guardedPaths,
        guardedExemptPaths,
      });
      const laneDir = manager.laneDir(laneId);
      await inspectLaneBundle({ laneDir });
      const result = await verifyAndApplyBundle({
        laneDir,
        targetDir: resolvedTarget,
        approvedBundleHash,
        humanApproved: true,
        policy,
        confirmProtectedPaths: Boolean(flags.confirmProtected),
        allowModeChange: Boolean(flags.allowModeChange),
        protectedPaths,
        guardedPaths,
        guardedExemptPaths,
      });
      printOutput(result, flags.json, r => `Applied lane ${r.laneId} (${r.method}, bundleHash=${r.bundleHash}, files=${r.filesChanged.length})`);
      return;
    }
    if (action === 'discard') {
      if (!laneId) throw new Error('laneId is required');
      const result = await manager.discardLane(laneId, { force: Boolean(flags.force) });
      printOutput(result, flags.json, r => `Discarded lane ${r.laneId}`);
      return;
    }
  }

  throw new Error(`Unknown command: ${positionals.join(' ')}\n\n${usage()}`);
}

main().catch(err => {
  process.stderr.write(`${err?.message || String(err)}\n`);
  process.exit(1);
});
