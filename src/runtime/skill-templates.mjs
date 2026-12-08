export const SKILLS_GITIGNORE = '_draft/\n.skill-usage.json\n';

export const SKILLS_GUIDE_MD = `# 本地沉淀技能实战手册（SKILLS-GUIDE）

## 1. 软硬分层
- 软外壳（\`SKILL.md\`）：声明何时使用、前置准备与平台分支、模型裁量点及交付/降级方案。
- 硬内核（\`run.mjs\`）：纯 Node.js 24+ \`node:\` 内置模块实现，零第三方依赖；支持 \`--check\` / \`--selftest\` / \`--dry-run\` / \`--input <json>\`，stdout 仅输出标准 JSON \`{ ok, result, artifacts, next? }\`，退出码约定 \`0\` 成功、\`2\` 输入错误、\`3\` 前置缺失。

## 2. World 零依赖红线
- \`run.mjs\` 作为子进程不得直连其他 World 的本地端口或读写其 \`dataDir\`。
- 跨 World 协作动作仅在 \`SKILL.md\` 的 \`requires\` 中软声明并给出降级分支，由主循环模型按当前环境裁量执行。

## 3. 草稿转正流程
1. 对话中得到用户认可后，先用 \`workspace_write\` 落盘至 \`_draft/<name>/\`（可参考 \`_template/\`）。
2. 运行 \`--check\` 与 \`--selftest\`（基于真实 \`fixtures/\` 校验，不造假绿）。
3. 经过第二次真实复用验证稳定后，移出 \`_draft/\` 至顶层 \`<name>/\` 并执行 \`git commit\` 存档。

## 4. 出错才修与回滚
- 平时不主动重构稳定技能；仅在真实报错时携带失败作业证据走 \`_draft/\` 修改、重跑 \`--selftest\` 后再提交。
- 若改动引入回归，直接用 \`git revert\` 一键回退到上一稳定提交。

## 5. 与记忆分离红线
- 记忆系统存放事实、偏好与「为什么」；技能目录只存放可复用的「怎么做」。
- 严禁在技能正文、脚本或 fixtures 中写入个人隐私、账号密码、Token 或凭据。
`;

export const TEMPLATE_SKILL_MD = `---
name: example-skill
description: 模板示例技能：校验结构化输入并返回汇总 JSON
platforms: [linux, win32, darwin]
requires: []
sideEffects: none
entry: run.mjs
---

## 何时用
需要将输入文本按指定次数整理为结构化摘要时使用（此为模板，复制至 \`_draft/<你的技能名>/\` 后改写）。

## 前置准备与平台分支
- 仅依赖宿主 Node.js 24+，Linux / Windows / macOS 行为一致。
- 执行前可运行 \`node run.mjs --check\` 校验运行环境。

## 裁量点
- 若用户未给 \`repeat\`，默认取 \`1\`；超过上限时向用户确认而非静默截断。

## 交付与降级
- 正常情况直接回报 \`result.summary\`；若无执行权限，仅按本手册步骤人工完成整理。
`;

export const TEMPLATE_FIXTURE_JSON = JSON.stringify({
  input: { text: 'hello-skill', repeat: 2 },
  expected: { summary: 'hello-skill x2', count: 2 },
}, null, 2) + '\n';

export const TEMPLATE_RUN_MJS = `import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function emit(code, payload) {
  process.stdout.write(JSON.stringify(payload) + '\\n');
  process.exit(code);
}

function runCore(input, { dryRun = false } = {}) {
  if (!input || typeof input !== 'object' || typeof input.text !== 'string' || !input.text.trim()) {
    return { code: 2, payload: { ok: false, result: null, artifacts: [], next: 'input.text must be a non-empty string' } };
  }
  const repeat = input.repeat === undefined ? 1 : input.repeat;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
    return { code: 2, payload: { ok: false, result: null, artifacts: [], next: 'input.repeat must be an integer 1..20' } };
  }
  const summary = \`\${input.text.trim()} x\${repeat}\`;
  return { code: 0, payload: { ok: true, result: { summary, count: repeat, dryRun }, artifacts: [] } };
}

const args = process.argv.slice(2);
if (args.includes('--check')) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 24) emit(3, { ok: false, result: null, artifacts: [], next: 'Requires Node.js >= 24' });
  emit(0, { ok: true, result: { node: process.versions.node, platform: process.platform }, artifacts: [] });
}

if (args.includes('--selftest')) {
  let fixture;
  try {
    fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'sample.json'), 'utf8'));
  } catch (err) {
    emit(3, { ok: false, result: null, artifacts: [], next: \`Missing fixture: \${err.message}\` });
  }
  const out = runCore(fixture.input);
  const pass = out.code === 0
    && out.payload.result?.summary === fixture.expected?.summary
    && out.payload.result?.count === fixture.expected?.count;
  emit(pass ? 0 : 2, { ok: pass, result: out.payload.result, artifacts: [] });
}

const dryRun = args.includes('--dry-run');
const idx = args.indexOf('--input');
let raw = '';
if (idx >= 0) {
  const spec = args[idx + 1] ?? '';
  if (!spec) emit(2, { ok: false, result: null, artifacts: [], next: '--input requires a JSON string or file path' });
  try {
    raw = spec.trim().startsWith('{') ? spec : readFileSync(spec, 'utf8');
  } catch (err) {
    emit(err?.code === 'ENOENT' ? 3 : 2, { ok: false, result: null, artifacts: [], next: \`Cannot read input: \${err.message}\` });
  }
} else if (dryRun) {
  raw = JSON.stringify({ text: 'dry-run', repeat: 1 });
} else {
  emit(2, { ok: false, result: null, artifacts: [], next: 'Pass --check, --selftest, --dry-run, or --input <json>' });
}

let parsed;
try {
  parsed = JSON.parse(raw);
} catch {
  emit(2, { ok: false, result: null, artifacts: [], next: 'Invalid JSON input' });
}
const out = runCore(parsed, { dryRun });
emit(out.code, out.payload);
`;
