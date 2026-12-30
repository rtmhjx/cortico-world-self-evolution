// One API 6 owner. The two existing definitions still own every tool,
// permission check, storage path and child process. No second event loop.
import { readFileSync } from 'node:fs';

// Re-using the compatibility composer with the optional distribution must
// not wrap the same bridge twice. Keep this out of the public API 6 keys.
const original = new WeakMap();

export function renderPromptWithVars(template, vars) {
  return template.replace(/\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g, (whole, name, fallback) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return whole;
    const value = vars[name] ?? '';
    if (value !== '') return value;
    return fallback === undefined ? '' : fallback.trim();
  }).trim();
}

export function composeWorkspace(workspace, operator, promptPath, { enabledByDefault = true } = {}) {
  workspace = original.get(workspace) ?? workspace;
  const id = workspace.id;
  const owner = `world:${id}`;
  const label = '工作区与按需算子';
  const prefix = `worlds.${id}.operator.`;
  const tools = [...workspace.describe.tools, ...operator.describe.tools];
  const names = tools.map(tool => tool.name);
  if (new Set(names).size !== names.length) throw new Error('Duplicate workspace tool name');

  function operatorContext(ctx) {
    const section = ctx.cfg?.operator;
    if (section !== undefined && (!section || typeof section !== 'object' || Array.isArray(section))) {
      throw new TypeError('workspace.operator must be a config object');
    }
    if (section?.enabled !== undefined && typeof section.enabled !== 'boolean') {
      throw new TypeError('workspace.operator.enabled must be a boolean');
    }
    if (!(section?.enabled ?? enabledByDefault)) return null;
    const cfg = { ...operator.defaults(), ...section, enabled: true };
    if (Array.isArray(cfg.protectedIds)) {
      cfg.protectedIds = [...new Set([...cfg.protectedIds, id, operator.id, 'hot-change'])];
    }
    // A dynamically loaded tool cannot shadow a workspace tool, including
    // one deliberately disabled by this installation.
    if (Array.isArray(cfg.reservedToolNames)) {
      cfg.reservedToolNames = [...new Set([...cfg.reservedToolNames, ...names])];
    }
    return {
      ...ctx, id, cfg,
      persist(patch) {
        const next = { ...cfg, ...patch };
        ctx.persist?.({ operator: next });
        Object.assign(cfg, patch);
      },
    };
  }

  function configGroups(operatorUi, zh) {
    const group = operatorUi?.config?.[0];
    const properties = {
      [prefix + 'enabled']: {
        type: 'boolean', title: zh ? '启用按需算子' : 'Enable on-demand Worlds', 'x-hot': false,
      },
    };
    for (const [path, setting] of Object.entries(group?.schema.properties ?? {})) {
      const oldPrefix = `worlds.${operator.id}.`;
      if (!path.startsWith(oldPrefix)) throw new Error(`Unknown operator setting: ${path}`);
      properties[prefix + path.slice(oldPrefix.length)] = setting;
    }
    return [{
      id: owner, owner,
      schema: {
        type: 'object', title: zh ? '按需算子' : 'On-demand Worlds',
        ...group?.schema, properties,
      },
    }];
  }

  const definition = {
    id, label: enabledByDefault ? label : workspace.label,
    defaults: () => ({ ...workspace.defaults(), operator: { ...operator.defaults(), enabled: enabledByDefault } }),
    // The static catalogue describes a fresh install. Opt-in deployments
    // obtain the seventh tool and matching prompt from the live instance.
    describe: enabledByDefault
      ? { tools, events: [...workspace.describe.events, ...operator.describe.events] }
      : workspace.describe,
    preflight(ctx = {}) {
      workspace.preflight?.(ctx);
      const child = operatorContext(ctx);
      if (child) operator.preflight?.(child);
    },
    create(ctx = {}, deps = {}) {
      const child = operatorContext(ctx);
      const files = workspace.create(ctx, deps);
      if (!child) {
        // Preserve the original workspace API. Do not create a manager,
        // inspect a registry, or inject a bridge prompt while disabled.
        const baseUi = files.webUi.bind(files);
        files.webUi = (language = 'zh') => ({
          ...baseUi(language), config: configGroups(null, language === 'zh' || language === 'zh-Hant'),
        });
        return files;
      }
      const bridge = operator.create(child);
      if (files.handlers instanceof Map) {
        for (const tool of bridge.tools()) files.handlers.set(tool.name, tool.handler);
      }
      const hasFiles = files.envPromptVars() !== null;

      async function stop(opts) {
        const results = await Promise.allSettled([files, bridge].filter(Boolean).map(async world => world.stop(opts)));
        const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
        if (errors.length) throw new AggregateError(errors, 'Workspace shutdown failed');
      }

      return {
        ...files, id,
        renderEnvPrompt() {
          const vars = this.envPromptVars();
          if (!vars) return '';
          const doc = this.webUi().promptDocs[0];
          return renderPromptWithVars(readFileSync(doc.path, 'utf8'), vars);
        },
        tools: () => [...files.tools(), ...bridge.tools()],
        envPromptVars() {
          const vars = files.envPromptVars();
          return { ...vars, ...bridge.envPromptVars() };
        },
        webUi(language = 'zh') {
          const zh = language === 'zh' || language === 'zh-Hant';
          const base = files.webUi(language);
          const extra = bridge.webUi(language);
          const title = zh ? label : 'Workspace & on-demand Worlds';
          // Core reads one envPrompt per World. A disabled component supplies
          // neither a template nor variables, including in operator-only mode.
          const mainDoc = base.promptDocs[0];
          const childDoc = extra.promptDocs[0];
          const doc = !hasFiles ? childDoc : {
            path: promptPath,
            vars: [...mainDoc.vars, ...childDoc.vars],
            description: zh ? '可用宿主能力与动态目录。' : 'Host capabilities and registered Worlds.',
          };
          return {
            ...base, ...extra,
            label: title,
            lamps: [...base.lamps, ...(extra?.lamps ?? [])],
            config: configGroups(extra, zh),
            promptDocs: [{ ...doc, key: mainDoc.key, role: 'envPrompt', title }],
          };
        },
        async start(host) {
          try {
            await files.start(host);
            await bridge.start(host);
          } catch (cause) {
            try { await stop(); }
            catch (cleanup) { throw new AggregateError([cause, cleanup], 'Workspace startup and cleanup failed'); }
            throw cause;
          }
        },
        stop,
      };
    },
  };
  original.set(definition, workspace);
  return definition;
}
