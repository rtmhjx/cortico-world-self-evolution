// cortico-world-dynamic-operator · Cortico WebUI Client Bundle (ESM)
// Pure browser ESM: renders strictly inside ctx.root, zero runtime imports.

const RUNTIME_POLL_MS = 2000;
const TTL_PRESETS_SEC = [60, 120, 300, 1800];

const I18N = {
  zh: {
    statDiscovered: '已发现 World',
    statSystem: '锁定 System',
    statDynamic: '动态按需池',
    statTools: '纳管工具数',
    btnScan: '重新扫描',
    btnReload: '热重载规则',
    rulesTip: '提示：把某个 World 移入「动态按需池」后，请到 Cortico 主扩展列表关闭它的常驻开关，即可释放顶层 System 工具位；模型需要时会自动通过 world_operator 按需挂载。',
    rulesFileLabel: '规则文件',
    rulesInMemory: '当前仅内存生效（未配置 dataDir）',
    globalTitle: '全局规矩',
    globalDesc: '设置默认空闲回收时间，以及始终留在 System 的受保护 World 名单（算子桥不会接管或卸载它们）。',
    defaultTtlLabel: '默认空闲卸载（秒）',
    btnSaveTtl: '保存默认时长',
    protectedLabel: '锁定常驻 System 名单',
    protectedPlaceholder: '输入 World ID 回车或点添加',
    btnAddProtected: '添加保护',
    discoveredTitle: '本机已安装 World 分层',
    discoveredDesc: '直接切换每个扩展的归属：留在 System、放入动态按需池，或暂不纳管。独立超时留空即跟随全局默认。',
    discoveredEmpty: '未扫描到其他已安装 World 扩展（可在下方手动添加入口文件）。',
    policySystem: '留在 System',
    policyDynamic: '动态按需池',
    policyUnmanaged: '未纳管',
    ttlFollowGlobal: '跟随默认',
    ttlUnitSec: '秒空闲卸载',
    ttlApply: '设时长',
    stateEnabled: '启用中',
    statePaused: '已暂停',
    btnPause: '暂停',
    btnEnable: '启用',
    btnEdit: '编辑',
    btnDelete: '移出',
    toolsCount: (n) => `${n} 个工具`,
    hasEnvPrompt: '含提示词',
    hasExpCard: '含经验卡',
    mountedNow: '挂载中',
    entryMissing: '入口文件不存在',
    customTitle: '自定义动态 World 条目',
    customDesc: '未出现在自动扫描目录里的本地 World 模块，可在此集中管理。',
    customEmpty: '暂无手动添加的独立条目。',
    addFormTitle: '手动添加 / 编辑动态 World',
    addFormDesc: '填写 World ID 与 ESM 入口路径（.mjs / .js），保存后无需重启立即热生效。',
    fieldId: 'World ID',
    fieldLabel: '显示名称',
    fieldModulePath: '入口模块路径',
    fieldSummary: '一句话用途摘要',
    fieldTools: '声明工具名（逗号分隔，可选）',
    fieldTtlSec: '独立空闲卸载（秒，留空跟随默认）',
    fieldCardPath: '经验卡路径（可选 .md / .json）',
    btnBrowse: '浏览选择…',
    btnSaveWorld: '保存进动态池',
    btnResetForm: '清空表单',
    savedOk: '规则已保存并热生效',
    reloadedOk: '已从磁盘热重载最新规则',
    scannedOk: '已完成已安装 World 扫描',
    errPrefix: '操作失败：',
    confirmRemoveTitle: '移出动态按需池',
    confirmRemoveBody: (id) => `确定将「${id}」从动态按需池移除吗？若当前已挂载会先安全卸载。`,
    // Runtime panel
    rtStatCatalog: '可挂载算子',
    rtStatMounted: '当前活跃挂载',
    rtStatCalls: '累计子工具调用',
    rtStatReclaimed: '空闲自动回收',
    btnRefresh: '立即刷新',
    btnSweep: '清理过期挂载',
    mountedTitle: '当前活跃子进程',
    mountedDesc: '空闲倒计时归零且无在途调用时自动停止并回收进程组。',
    mountedEmpty: '当前没有挂载中的动态 World，顶层上下文保持零额外工具膨胀。',
    colWorld: 'World',
    colState: '状态',
    colRemaining: '剩余空闲',
    colRefsCalls: '引用 / 调用',
    colTools: '子工具',
    colAction: '操作',
    btnUnmount: '卸载',
    btnForceUnmount: '强制卸载',
    catalogTitle: '动态池目录与手动测试挂载',
    catalogDesc: '可在此一键测试子进程挂载与工具握手是否正常。',
    catalogEmpty: '动态按需池为空，请先在「规矩与池化」页添加。',
    btnTestMount: '测试挂载',
    protectedBadge: '受保护',
    ttlNever: '常驻不回收',
    mountedOk: (id) => `已挂载 ${id}`,
    unmountedOk: (id) => `已卸载 ${id}`,
    sweptOk: (n) => `已检查并回收 ${n} 个到期实例`,
  },
  en: {
    statDiscovered: 'Discovered Worlds',
    statSystem: 'Pinned in System',
    statDynamic: 'Dynamic Pool',
    statTools: 'Pooled Tools',
    btnScan: 'Rescan Installed',
    btnReload: 'Hot Reload',
    rulesTip: 'Tip: After moving a World into the Dynamic Pool, turn off its resident switch in the main Cortico extensions list to free System tool slots. The model can mount it on demand via world_operator.',
    rulesFileLabel: 'Rules File',
    rulesInMemory: 'In-memory mode (no dataDir configured)',
    globalTitle: 'Global Rules',
    globalDesc: 'Configure default idle unload timeout and System-protected World IDs that the bridge must never hijack or unmount.',
    defaultTtlLabel: 'Default Idle Unload (sec)',
    btnSaveTtl: 'Save Default TTL',
    protectedLabel: 'System-Protected World IDs',
    protectedPlaceholder: 'Enter World ID and press Add',
    btnAddProtected: 'Add Protected',
    discoveredTitle: 'Installed Cortico Worlds',
    discoveredDesc: 'Assign each extension to System, Dynamic Pool, or Unmanaged. Leave per-World timeout blank to inherit the global default.',
    discoveredEmpty: 'No other installed Cortico World packages found (you can add local module paths manually below).',
    policySystem: 'Keep in System',
    policyDynamic: 'Dynamic Pool',
    policyUnmanaged: 'Unmanaged',
    ttlFollowGlobal: 'Default',
    ttlUnitSec: 'sec idle TTL',
    ttlApply: 'Set TTL',
    stateEnabled: 'Enabled',
    statePaused: 'Paused',
    btnPause: 'Pause',
    btnEnable: 'Enable',
    btnEdit: 'Edit',
    btnDelete: 'Remove',
    toolsCount: (n) => `${n} tool${n === 1 ? '' : 's'}`,
    hasEnvPrompt: 'ENV_PROMPT',
    hasExpCard: 'Exp Card',
    mountedNow: 'Mounted',
    entryMissing: 'Entry missing',
    customTitle: 'Custom Pooled Worlds',
    customDesc: 'Local World entries added manually outside auto-discovered extension directories.',
    customEmpty: 'No custom manual entries yet.',
    addFormTitle: 'Add / Edit Custom Dynamic World',
    addFormDesc: 'Provide a World ID and ESM entry file (.mjs / .js). Changes apply immediately without restarting Cortico.',
    fieldId: 'World ID',
    fieldLabel: 'Display Name',
    fieldModulePath: 'Module Entry Path',
    fieldSummary: 'Short Summary',
    fieldTools: 'Declared Tool Names (comma-separated, optional)',
    fieldTtlSec: 'Custom Idle TTL (sec, blank = global default)',
    fieldCardPath: 'Experience Card Path (optional .md / .json)',
    btnBrowse: 'Browse…',
    btnSaveWorld: 'Save to Dynamic Pool',
    btnResetForm: 'Clear Form',
    savedOk: 'Rules saved and hot-reloaded',
    reloadedOk: 'Reloaded rules from disk',
    scannedOk: 'Installed Worlds rescanned',
    errPrefix: 'Action failed: ',
    confirmRemoveTitle: 'Remove from Dynamic Pool',
    confirmRemoveBody: (id) => `Remove "${id}" from the dynamic pool? If currently mounted, it will be safely unmounted first.`,
    // Runtime panel
    rtStatCatalog: 'Pooled Operators',
    rtStatMounted: 'Active Mounts',
    rtStatCalls: 'Total Sub-tool Calls',
    rtStatReclaimed: 'TTL Reclaimed',
    btnRefresh: 'Refresh',
    btnSweep: 'Sweep Expired',
    mountedTitle: 'Active Mounted Subprocesses',
    mountedDesc: 'Idle instances automatically stop and reap their process tree once countdown reaches zero with no in-flight calls.',
    mountedEmpty: 'No dynamic Worlds currently mounted. Top-level tool list stays lean.',
    colWorld: 'World',
    colState: 'State',
    colRemaining: 'Idle Remaining',
    colRefsCalls: 'Refs / Calls',
    colTools: 'Tools',
    colAction: 'Action',
    btnUnmount: 'Unmount',
    btnForceUnmount: 'Force',
    catalogTitle: 'Dynamic Catalog & Test Mount',
    catalogDesc: 'Manually mount an operator to verify child process startup and tool handshake.',
    catalogEmpty: 'Dynamic pool is empty. Configure Worlds in the Rules & Pooling tab first.',
    btnTestMount: 'Test Mount',
    protectedBadge: 'Protected',
    ttlNever: 'Resident',
    mountedOk: (id) => `Mounted ${id}`,
    unmountedOk: (id) => `Unmounted ${id}`,
    sweptOk: (n) => `Swept ${n} expired mount(s)`,
  },
};

function pickLang(language) {
  return language === 'zh' || language === 'zh-Hant' ? I18N.zh : I18N.en;
}

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

function formatSecondsFriendly(ms, lang) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (lang === I18N.zh) {
    return rem > 0 ? `${min}分${rem}秒` : `${min}分钟`;
  }
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function parsePositiveSecToMs(secText) {
  const trimmed = String(secText ?? '').trim();
  if (!trimmed) return null;
  const sec = Number(trimmed);
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error('TTL must be a positive number of seconds');
  }
  return Math.max(1000, Math.round(sec * 1000));
}

function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function hideEmptySheetHeading(sheet) {
  const h3 = sheet.el.querySelector('h3');
  if (h3 && !h3.textContent.trim()) h3.remove();
}

function mountRules(ctx) {
  const ui = ctx.ui;
  const t = pickLang(ctx.language);
  const wrap = ui.h('div', 'dynop-panel');
  ctx.root.appendChild(wrap);

  let currentState = null;

  // Overview sheet
  const topSheet = ui.sheet({ title: '' });
  hideEmptySheetHeading(topSheet);
  const statsHost = ui.h('div');
  const toolbar = ui.h('div', 'dynop-toolbar');
  const tbLeft = ui.h('div', 'dynop-toolbar-left');
  const tbRight = ui.h('div', 'dynop-toolbar-right');
  const rulesPathText = ui.h('span', 'dynop-mono-trunc', '');
  const msgLine = ui.msgline('');

  function say(text, bad = false) {
    msgLine.textContent = text || '';
    msgLine.classList.toggle('bad', Boolean(bad));
  }

  const scanBtn = ui.button(t.btnScan, {
    size: 'sm',
    onClick: () => void runAction('scan', {}, t.scannedOk),
  });
  const reloadBtn = ui.button(t.btnReload, {
    size: 'sm',
    onClick: () => void runAction('reload', {}, t.reloadedOk),
  });
  tbLeft.append(scanBtn, reloadBtn);
  tbRight.append(ui.h('span', 'dynop-subtle', `${t.rulesFileLabel}:`), rulesPathText);
  toolbar.append(tbLeft, tbRight);

  const tipBox = ui.h('div', 'dynop-notice', t.rulesTip);
  topSheet.body.append(statsHost, toolbar, tipBox, msgLine);
  wrap.appendChild(topSheet.el);

  // Global rules sheet
  const globalSheet = ui.sheet({ title: t.globalTitle, desc: t.globalDesc });
  const defaultTtlInput = ui.input({
    type: 'number',
    value: '120',
    placeholder: '120',
    cls: 'mono dynop-ttl-input',
    onCommit: () => void saveDefaultTtl(),
  });
  const saveTtlBtn = ui.button(t.btnSaveTtl, {
    size: 'sm',
    variant: 'primary',
    onClick: () => void saveDefaultTtl(),
  });
  const presetsBox = ui.h('div', 'dynop-presets');
  for (const sec of TTL_PRESETS_SEC) {
    const label = sec >= 60 ? `${sec}s (${Math.round(sec / 60)}m)` : `${sec}s`;
    presetsBox.appendChild(
      ui.button(label, {
        size: 'sm',
        onClick: () => {
          defaultTtlInput.value = String(sec);
          void saveDefaultTtl();
        },
      }),
    );
  }
  const ttlBar = ui.rowbar();
  ttlBar.append(defaultTtlInput, saveTtlBtn, presetsBox);

  const protectedTagsBox = ui.h('div', 'dynop-tags');
  const addProtInput = ui.input({
    type: 'text',
    placeholder: t.protectedPlaceholder,
    cls: 'mono',
    onCommit: () => void addProtectedId(),
  });
  const addProtBtn = ui.button(t.btnAddProtected, {
    size: 'sm',
    onClick: () => void addProtectedId(),
  });
  const addProtBar = ui.rowbar();
  addProtBar.append(addProtInput, addProtBtn);

  globalSheet.body.append(
    ui.field(t.defaultTtlLabel, ttlBar),
    ui.section(t.protectedLabel),
    protectedTagsBox,
    addProtBar,
  );
  wrap.appendChild(globalSheet.el);

  // Discovered installed Worlds sheet
  const discoveredSheet = ui.sheet({ title: t.discoveredTitle, desc: t.discoveredDesc });
  const discoveredListHost = ui.h('div', 'dynop-list');
  discoveredSheet.body.appendChild(discoveredListHost);
  wrap.appendChild(discoveredSheet.el);

  // Custom manual entries sheet
  const customSheet = ui.sheet({ title: t.customTitle, desc: t.customDesc });
  const customListHost = ui.h('div', 'dynop-list');
  customSheet.body.appendChild(customListHost);
  wrap.appendChild(customSheet.el);

  // Manual Add / Edit form sheet
  const formSheet = ui.foldSheet('dynop-add-world', {
    title: t.addFormTitle,
    desc: t.addFormDesc,
    defaultOpen: false,
  });
  const fId = ui.input({ type: 'text', placeholder: 'web-research', cls: 'mono' });
  const fLabel = ui.input({ type: 'text', placeholder: 'Web Research' });
  const fModulePath = ui.input({ type: 'text', placeholder: './worlds/example/src/world.mjs', cls: 'mono' });
  const fSummary = ui.input({ type: 'text', placeholder: 'Web & paper search operator' });
  const fTools = ui.input({ type: 'text', placeholder: 'web_search, web_fetch', cls: 'mono' });
  const fTtlSec = ui.input({ type: 'number', placeholder: '120', cls: 'mono' });
  const fCardPath = ui.input({ type: 'text', placeholder: './experience-cards/web-and-research.md', cls: 'mono' });

  const browseModBtn = ui.button(t.btnBrowse, {
    size: 'sm',
    onClick: async () => {
      if (typeof ctx.pickPath !== 'function') return;
      try {
        const picked = await ctx.pickPath({
          kind: 'file',
          currentPath: fModulePath.value.trim() || undefined,
          extensions: ['.mjs', '.js'],
        });
        if (picked) fModulePath.value = picked;
      } catch (err) {
        say(`${t.errPrefix}${errText(err)}`, true);
      }
    },
  });
  if (typeof ctx.pickPath !== 'function') browseModBtn.hidden = true;

  const browseCardBtn = ui.button(t.btnBrowse, {
    size: 'sm',
    onClick: async () => {
      if (typeof ctx.pickPath !== 'function') return;
      try {
        const picked = await ctx.pickPath({
          kind: 'file',
          currentPath: fCardPath.value.trim() || undefined,
          extensions: ['.md', '.json'],
        });
        if (picked) fCardPath.value = picked;
      } catch (err) {
        say(`${t.errPrefix}${errText(err)}`, true);
      }
    },
  });
  if (typeof ctx.pickPath !== 'function') browseCardBtn.hidden = true;

  const modPathRow = ui.h('div', 'dynop-path-row');
  modPathRow.append(fModulePath, browseModBtn);
  const cardPathRow = ui.h('div', 'dynop-path-row');
  cardPathRow.append(fCardPath, browseCardBtn);

  const grid = ui.h('div', 'dynop-form-grid');
  grid.append(
    ui.field(t.fieldId, fId),
    ui.field(t.fieldLabel, fLabel),
    ui.field(t.fieldTtlSec, fTtlSec),
    ui.field(t.fieldTools, fTools),
  );

  function resetForm() {
    fId.value = '';
    fLabel.value = '';
    fModulePath.value = '';
    fSummary.value = '';
    fTools.value = '';
    fTtlSec.value = '';
    fCardPath.value = '';
  }

  function fillFormFromEntry(entry) {
    fId.value = entry.id || '';
    fLabel.value = entry.label || '';
    fModulePath.value = entry.modulePath || '';
    fSummary.value = entry.summary || '';
    fTools.value = Array.isArray(entry.toolNames) ? entry.toolNames.join(', ') : '';
    fTtlSec.value = entry.ttlOverrideMs ? String(Math.round(entry.ttlOverrideMs / 1000)) : '';
    fCardPath.value = entry.experienceCardPath || '';
    if (formSheet.el.tagName === 'DETAILS') {
      formSheet.el.open = true;
    }
    fId.focus();
  }

  const saveWorldBtn = ui.button(t.btnSaveWorld, {
    variant: 'primary',
    size: 'sm',
    onClick: () => void submitCustomWorld(),
  });
  const clearFormBtn = ui.button(t.btnResetForm, {
    size: 'sm',
    onClick: () => resetForm(),
  });
  const formActions = ui.actions();
  formActions.append(saveWorldBtn, clearFormBtn);

  formSheet.body.append(
    grid,
    ui.field(t.fieldModulePath, modPathRow),
    ui.field(t.fieldSummary, fSummary),
    ui.field(t.fieldCardPath, cardPathRow),
    formActions,
  );
  wrap.appendChild(formSheet.el);

  async function runAction(method, payload, okToast = '') {
    try {
      const next = await ctx.invoke(method, [payload]);
      if (ctx.signal?.aborted) return;
      renderState(next);
      say(okToast, false);
      if (okToast && typeof ui.toast === 'function') ui.toast(okToast, 'ok');
      if (typeof ctx.refresh === 'function') void ctx.refresh().catch(() => {});
    } catch (err) {
      if (ctx.signal?.aborted) return;
      const msg = `${t.errPrefix}${errText(err)}`;
      say(msg, true);
      if (typeof ui.toast === 'function') ui.toast(msg, 'bad');
    }
  }

  async function saveDefaultTtl() {
    try {
      const ms = parsePositiveSecToMs(defaultTtlInput.value);
      if (!ms) throw new Error('Please enter default idle seconds');
      await runAction('saveGlobal', { defaultTtlMs: ms }, t.savedOk);
    } catch (err) {
      say(`${t.errPrefix}${errText(err)}`, true);
    }
  }

  async function addProtectedId() {
    const raw = addProtInput.value.trim();
    if (!raw || !currentState) return;
    const nextList = [...new Set([...(currentState.protectedIds || []), raw])];
    addProtInput.value = '';
    await runAction('saveGlobal', { protectedIds: nextList }, t.savedOk);
  }

  async function removeProtectedId(id) {
    if (!currentState) return;
    const nextList = (currentState.protectedIds || []).filter((x) => x !== id);
    await runAction('saveGlobal', { protectedIds: nextList }, t.savedOk);
  }

  async function submitCustomWorld() {
    try {
      const id = fId.value.trim();
      const modulePath = fModulePath.value.trim();
      if (!id || !modulePath) {
        throw new Error('World ID and Module Entry Path are required');
      }
      const ttlMs = parsePositiveSecToMs(fTtlSec.value);
      const toolNames = fTools.value
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await runAction(
        'upsertWorld',
        {
          id,
          label: fLabel.value.trim() || id,
          summary: fSummary.value.trim(),
          modulePath,
          toolNames,
          ttlMs,
          enabled: true,
          experienceCardPath: fCardPath.value.trim(),
        },
        t.savedOk,
      );
      resetForm();
    } catch (err) {
      say(`${t.errPrefix}${errText(err)}`, true);
    }
  }

  function renderDiscoveredCard(item, defaultTtlSec) {
    const isDynamic = item.policy === 'dynamic' || item.policy === 'disabled';
    const card = ui.h(
      'div',
      `dynop-card${isDynamic ? ' is-dynamic' : item.policy === 'system' ? ' is-system' : ''}`,
    );

    const head = ui.h('div', 'dynop-card-head');
    const titleRow = ui.h('div', 'dynop-card-title');
    titleRow.append(
      ui.h('span', 'dynop-card-name', item.label || item.id),
      ui.h('span', 'dynop-card-id', `${item.id}${item.version ? ` · v${item.version}` : ''}`),
      ui.chip(t.toolsCount(item.toolCount || (item.toolNames || []).length || 0), 'plain'),
    );
    if (item.hasEnvPrompt) titleRow.appendChild(ui.chip(t.hasEnvPrompt, 'plain'));
    if (item.hasExperienceCard) titleRow.appendChild(ui.chip(t.hasExpCard, 'accent'));
    if (item.entryExists === false) titleRow.appendChild(ui.chip(t.entryMissing, 'warn'));

    const segValue = item.policy === 'disabled' ? 'dynamic' : item.policy;
    const seg = ui.segmented(
      [
        { value: 'system', label: t.policySystem },
        { value: 'dynamic', label: t.policyDynamic },
        { value: 'unmanaged', label: t.policyUnmanaged },
      ],
      {
        value: segValue,
        size: 'sm',
        onSelect: (val) => {
          void runAction(
            'setPolicy',
            {
              id: item.id,
              policy: val,
              modulePath: item.modulePath,
              label: item.label,
              summary: item.summary,
              packageName: item.packageName,
              toolNames: item.toolNames,
              envPromptPath: item.envPromptPath,
              ttlMs: item.ttlOverrideMs ?? null,
            },
            t.savedOk,
          );
        },
      },
    );

    head.append(titleRow, seg.el);
    card.appendChild(head);

    if (item.summary) {
      card.appendChild(ui.h('div', 'dynop-card-desc', item.summary));
    }

    const meta = ui.h('div', 'dynop-card-meta');
    const metaLeft = ui.h('div', 'dynop-meta-left');
    const metaRight = ui.h('div', 'dynop-meta-right');

    const toolsPreview = (item.toolNames || []).slice(0, 6).join(', ');
    const moreCount = Math.max(0, (item.toolNames || []).length - 6);
    if (toolsPreview) {
      metaLeft.appendChild(
        ui.h('span', 'dynop-mono-trunc', `${toolsPreview}${moreCount > 0 ? ` +${moreCount}` : ''}`),
      );
    } else if (item.packageName) {
      metaLeft.appendChild(ui.h('span', 'dynop-mono-trunc', item.packageName));
    }

    if (isDynamic) {
      const statusPill = ui.pill(
        item.policy === 'dynamic' ? t.stateEnabled : t.statePaused,
        item.policy === 'dynamic' ? 'on' : 'off',
      );
      const ttlInput = ui.input({
        type: 'number',
        value: item.ttlOverrideMs ? String(Math.round(item.ttlOverrideMs / 1000)) : '',
        placeholder: `${t.ttlFollowGlobal} (${defaultTtlSec}s)`,
        cls: 'mono dynop-ttl-input',
        onCommit: () => void applyItemTtl(),
      });
      const applyTtlBtn = ui.button(t.ttlApply, {
        size: 'sm',
        onClick: () => void applyItemTtl(),
      });
      async function applyItemTtl() {
        try {
          const nextTtlMs = parsePositiveSecToMs(ttlInput.value);
          await runAction(
            'setPolicy',
            {
              id: item.id,
              policy: item.policy,
              modulePath: item.modulePath,
              ttlMs: nextTtlMs,
            },
            t.savedOk,
          );
        } catch (err) {
          say(`${t.errPrefix}${errText(err)}`, true);
        }
      }
      const toggleBtn = ui.button(item.policy === 'dynamic' ? t.btnPause : t.btnEnable, {
        size: 'sm',
        onClick: () => {
          void runAction(
            'setPolicy',
            {
              id: item.id,
              policy: item.policy === 'dynamic' ? 'disabled' : 'dynamic',
              modulePath: item.modulePath,
              ttlMs: item.ttlOverrideMs ?? null,
            },
            t.savedOk,
          );
        },
      });
      const ttlBox = ui.h('span', 'dynop-ttl-box');
      ttlBox.append(ttlInput, ui.h('span', 'dynop-subtle', t.ttlUnitSec), applyTtlBtn);
      metaRight.append(statusPill, ttlBox, toggleBtn);
    }

    meta.append(metaLeft, metaRight);
    card.appendChild(meta);
    return card;
  }

  function renderCustomCard(entry, defaultTtlSec) {
    const card = ui.h('div', 'dynop-card is-dynamic');
    const head = ui.h('div', 'dynop-card-head');
    const titleRow = ui.h('div', 'dynop-card-title');
    titleRow.append(
      ui.h('span', 'dynop-card-name', entry.label || entry.id),
      ui.h('span', 'dynop-card-id', entry.id),
      ui.pill(entry.enabled !== false ? t.stateEnabled : t.statePaused, entry.enabled !== false ? 'on' : 'off'),
    );
    if (entry.mounted) titleRow.appendChild(ui.pill(t.mountedNow, 'on'));
    if (entry.hasExperienceCard) titleRow.appendChild(ui.chip(t.hasExpCard, 'accent'));

    const actionsRow = ui.h('div', 'dynop-meta-right');
    if (!entry.readOnly) {
      const ttlInput = ui.input({
        type: 'number',
        value: entry.ttlOverrideMs ? String(Math.round(entry.ttlOverrideMs / 1000)) : '',
        placeholder: `${t.ttlFollowGlobal} (${defaultTtlSec}s)`,
        cls: 'mono dynop-ttl-input',
        onCommit: () => void updateCustomTtl(),
      });
      async function updateCustomTtl() {
        try {
          const ttlMs = parsePositiveSecToMs(ttlInput.value);
          await runAction('upsertWorld', { ...entry, ttlMs }, t.savedOk);
        } catch (err) {
          say(`${t.errPrefix}${errText(err)}`, true);
        }
      }
      const setTtlBtn = ui.button(t.ttlApply, {
        size: 'sm',
        onClick: () => void updateCustomTtl(),
      });
      const toggleBtn = ui.button(entry.enabled !== false ? t.btnPause : t.btnEnable, {
        size: 'sm',
        onClick: () => void runAction('upsertWorld', { ...entry, enabled: entry.enabled === false }, t.savedOk),
      });
      const editBtn = ui.button(t.btnEdit, {
        size: 'sm',
        onClick: () => fillFormFromEntry(entry),
      });
      const delBtn = ui.button(t.btnDelete, {
        size: 'sm',
        variant: 'danger',
        onClick: async () => {
          const ok = typeof ui.confirm === 'function'
            ? await ui.confirm({ title: t.confirmRemoveTitle, body: t.confirmRemoveBody(entry.id), danger: true })
            : true;
          if (!ok) return;
          await runAction('removeWorld', { id: entry.id }, t.savedOk);
        },
      });
      actionsRow.append(ttlInput, setTtlBtn, toggleBtn, editBtn, delBtn);
    }

    head.append(titleRow, actionsRow);
    card.appendChild(head);
    if (entry.summary) card.appendChild(ui.h('div', 'dynop-card-desc', entry.summary));
    if (entry.modulePath) {
      const meta = ui.h('div', 'dynop-card-meta');
      meta.appendChild(ui.h('span', 'dynop-mono-trunc', entry.modulePath));
      card.appendChild(meta);
    }
    return card;
  }

  function renderState(st) {
    if (!st) return;
    currentState = st;
    const stats = st.stats || {};
    const defaultTtlSec = Math.max(1, Math.round((st.defaultTtlMs || 120000) / 1000));

    clearChildren(statsHost);
    statsHost.appendChild(
      ui.statgrid([
        { label: t.statDiscovered, value: String(stats.discoveredCount ?? 0) },
        { label: t.statSystem, value: String(stats.systemCount ?? 0) },
        { label: t.statDynamic, value: String(stats.dynamicCount ?? 0), accent: (stats.dynamicCount ?? 0) > 0 },
        { label: t.statTools, value: String(stats.pooledToolCount ?? 0) },
      ]),
    );

    rulesPathText.textContent = st.rulesPath || t.rulesInMemory;
    rulesPathText.title = st.rulesPath || '';
    if (document.activeElement !== defaultTtlInput) {
      defaultTtlInput.value = String(defaultTtlSec);
    }

    clearChildren(protectedTagsBox);
    const mandatorySet = new Set(st.mandatoryProtectedIds || ['world-operator', 'dynamic-operator']);
    for (const id of st.protectedIds || []) {
      const locked = mandatorySet.has(id);
      const tag = ui.h('span', `dynop-tag${locked ? ' dynop-tag-lock' : ''}`);
      tag.appendChild(ui.h('span', null, id));
      if (!locked) {
        const del = ui.h('button', 'dynop-tag-del', '×');
        del.type = 'button';
        del.addEventListener('click', () => void removeProtectedId(id), { signal: ctx.signal });
        tag.appendChild(del);
      }
      protectedTagsBox.appendChild(tag);
    }

    clearChildren(discoveredListHost);
    const discovered = Array.isArray(st.discovered) ? st.discovered : [];
    if (discovered.length === 0) {
      discoveredListHost.appendChild(ui.placeholder(t.discoveredEmpty));
    } else {
      for (const item of discovered) {
        discoveredListHost.appendChild(renderDiscoveredCard(item, defaultTtlSec));
      }
    }

    clearChildren(customListHost);
    const customList = Array.isArray(st.customPooled) ? st.customPooled : [];
    customSheet.el.hidden = customList.length === 0;
    if (customList.length === 0) {
      customListHost.appendChild(ui.placeholder(t.customEmpty));
    } else {
      for (const entry of customList) {
        customListHost.appendChild(renderCustomCard(entry, defaultTtlSec));
      }
    }
  }

  void runAction('state', {});
}

function mountRuntime(ctx) {
  const ui = ctx.ui;
  const t = pickLang(ctx.language);
  const wrap = ui.h('div', 'dynop-panel');
  ctx.root.appendChild(wrap);

  const topSheet = ui.sheet({ title: '' });
  hideEmptySheetHeading(topSheet);
  const statsHost = ui.h('div');
  const msgLine = ui.msgline('');

  function say(text, bad = false) {
    msgLine.textContent = text || '';
    msgLine.classList.toggle('bad', Boolean(bad));
  }

  const refreshBtn = ui.button(t.btnRefresh, {
    size: 'sm',
    onClick: () => void refresh(),
  });
  const sweepBtn = ui.button(t.btnSweep, {
    size: 'sm',
    onClick: () => void runRuntimeOp('sweep', {}, (r) => t.sweptOk((r?.swept || []).length)),
  });
  const bar = ui.rowbar();
  bar.append(refreshBtn, sweepBtn);
  topSheet.body.append(statsHost, bar, msgLine);
  wrap.appendChild(topSheet.el);

  const mountedSheet = ui.sheet({ title: t.mountedTitle, desc: t.mountedDesc });
  const mountedTable = ui.table({
    head: [t.colWorld, t.colState, t.colRemaining, t.colRefsCalls, t.colTools, t.colAction],
  });
  mountedSheet.body.appendChild(mountedTable.el);
  wrap.appendChild(mountedSheet.el);

  const catalogSheet = ui.sheet({ title: t.catalogTitle, desc: t.catalogDesc });
  const catalogHost = ui.h('div', 'dynop-list');
  catalogSheet.body.appendChild(catalogHost);
  wrap.appendChild(catalogSheet.el);

  async function runRuntimeOp(method, payload, toastFn) {
    try {
      const res = await ctx.invoke(method, [payload]);
      if (ctx.signal?.aborted) return;
      renderRuntime(res);
      const okText = typeof toastFn === 'function' ? toastFn(res) : '';
      say(okText, false);
      if (okText && typeof ui.toast === 'function') ui.toast(okText, 'ok');
      if (typeof ctx.refresh === 'function') void ctx.refresh().catch(() => {});
    } catch (err) {
      if (ctx.signal?.aborted) return;
      const msg = `${t.errPrefix}${errText(err)}`;
      say(msg, true);
      if (typeof ui.toast === 'function') ui.toast(msg, 'bad');
    }
  }

  function renderRuntime(st) {
    if (!st) return;
    const catalog = Array.isArray(st.catalog) ? st.catalog : [];
    const mounted = Array.isArray(st.mounted) ? st.mounted : [];
    const metrics = st.metrics || {};

    clearChildren(statsHost);
    statsHost.appendChild(
      ui.statgrid([
        { label: t.rtStatCatalog, value: String(catalog.length) },
        { label: t.rtStatMounted, value: String(mounted.length), accent: mounted.length > 0 },
        { label: t.rtStatCalls, value: String(metrics.totalCalls ?? 0) },
        { label: t.rtStatReclaimed, value: String(metrics.ttlReclaimedCount ?? 0) },
      ]),
    );

    mountedTable.clear();
    if (mounted.length === 0) {
      mountedTable.addRow([ui.placeholder(t.mountedEmpty), '', '', '', '', '']);
    } else {
      for (const m of mounted) {
        const nameCell = ui.h('div');
        nameCell.append(
          ui.h('div', 'dynop-card-name', m.label || m.id),
          ui.h('div', 'dynop-card-id', m.id),
        );
        const statePill = ui.pill(m.state, m.state === 'mounted' ? 'on' : 'plain');
        const remText = m.protected
          ? ui.chip(t.ttlNever, 'plain')
          : ui.chip(
              m.remainingMs !== null && m.remainingMs !== undefined
                ? `${formatSecondsFriendly(m.remainingMs, t)} / ${formatSecondsFriendly(m.ttlMs || st.defaultTtlMs, t)}`
                : '—',
              m.remainingMs !== null && m.remainingMs < 15000 ? 'warn' : 'accent',
            );
        const rcCell = ui.h('span', 'mono', `ref:${m.refCount} · active:${m.activeCalls} · calls:${m.callCount ?? 0}`);
        const toolsCell = ui.h('span', 'dynop-mono-trunc', (m.tools || []).join(', ') || '—');

        const actCell = ui.rowbar();
        if (!m.protected) {
          actCell.append(
            ui.button(t.btnUnmount, {
              size: 'sm',
              onClick: () => void runRuntimeOp('unmount', { id: m.id }, () => t.unmountedOk(m.id)),
            }),
            ui.button(t.btnForceUnmount, {
              size: 'sm',
              variant: 'danger',
              onClick: () => void runRuntimeOp('unmount', { id: m.id, force: true }, () => t.unmountedOk(m.id)),
            }),
          );
        } else {
          actCell.appendChild(ui.chip(t.protectedBadge, 'plain'));
        }
        mountedTable.addRow([nameCell, statePill, remText, rcCell, toolsCell, actCell]);
      }
    }

    clearChildren(catalogHost);
    if (catalog.length === 0) {
      catalogHost.appendChild(ui.placeholder(t.catalogEmpty));
    } else {
      for (const item of catalog) {
        const row = ui.h('div', `dynop-card${item.mounted ? ' is-dynamic' : ''}`);
        const head = ui.h('div', 'dynop-card-head');
        const left = ui.h('div', 'dynop-card-title');
        left.append(
          ui.h('span', 'dynop-card-name', item.label || item.id),
          ui.h('span', 'dynop-card-id', item.id),
          ui.chip(
            item.protected ? t.ttlNever : `TTL ${formatSecondsFriendly(item.ttlMs || st.defaultTtlMs, t)}`,
            item.ttlOverrideMs ? 'accent' : 'plain',
          ),
        );
        if (item.hasExperienceCard) left.appendChild(ui.chip(t.hasExpCard, 'plain'));

        const right = ui.rowbar();
        if (item.mounted) {
          right.appendChild(ui.pill(t.mountedNow, 'on'));
          if (!item.protected) {
            right.appendChild(
              ui.button(t.btnUnmount, {
                size: 'sm',
                onClick: () => void runRuntimeOp('unmount', { id: item.id }, () => t.unmountedOk(item.id)),
              }),
            );
          }
        } else {
          right.appendChild(
            ui.button(t.btnTestMount, {
              size: 'sm',
              variant: 'primary',
              onClick: () => void runRuntimeOp('mount', { id: item.id }, () => t.mountedOk(item.id)),
            }),
          );
        }
        head.append(left, right);
        row.appendChild(head);
        if (item.summary) row.appendChild(ui.h('div', 'dynop-card-desc', item.summary));
        catalogHost.appendChild(row);
      }
    }
  }

  async function refresh() {
    try {
      const st = await ctx.invoke('status');
      if (ctx.signal?.aborted) return;
      renderRuntime(st);
    } catch (err) {
      if (ctx.signal?.aborted) return;
      say(`${t.errPrefix}${errText(err)}`, true);
    }
  }

  void refresh();
  ctx.interval(() => {
    void refresh();
  }, RUNTIME_POLL_MS);
}

export default {
  panels: {
    rules: { mount: mountRules },
    runtime: { mount: mountRuntime },
  },
};
