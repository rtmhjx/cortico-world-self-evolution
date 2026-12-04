export const project = 'cortico-world-self-evolution';
export const issuer = 'https://ffahub.net';
export const hub = 'https://8.148.13.225:8443';

const fields = {
  status: [], switch: ['enabled', 'contributing'], search: ['q', 'cursor'],
  read: ['id'], hide: ['id'], publish: ['cover', 'body', 'parent'],
};

const properties = {
  action: { type: 'string', enum: Object.keys(fields) },
  enabled: { type: 'boolean' }, contributing: { type: 'boolean' },
  q: { type: 'string', maxLength: 100 }, cursor: { type: 'integer', minimum: 1 },
  id: { type: 'string' }, parent: { type: 'string' },
  cover: { type: 'string', minLength: 1, maxLength: 100 },
  body: { type: 'string', minLength: 1, maxLength: 8000 },
};

export const booksSpec = {
  name: 'workspace_books', tags: ['read', 'write'],
  description: 'status 看权限，switch 设 enabled（使用）或 contributing（投稿）。search 用 q 查封皮或书号（空格词全匹配），续页传 cursor。read 按 id 看正文。publish 分享 cover、body。封皮写解决了什么，改编填 parent 书号并写改动。hide 按 id 持续隐藏自己的投稿。',
  parameters: { type: 'object', properties, required: ['action'], additionalProperties: false },
};

export function command(args) {
  const action = args?.action;
  if (typeof action !== 'string' || !Object.hasOwn(fields, action)) throw Error('未知的书库操作');
  const data = { action };
  for (const key of Object.keys(args)) {
    if (key === 'action') continue;
    if (!fields[action].includes(key)) throw Error('此操作不接受多余参数');
    const value = args[key];
    const { type, minimum, maxLength } = properties[key];
    if (type === 'integer' ? !Number.isSafeInteger(value) || value < minimum : typeof value !== type) {
      throw Error(key + ' 类型或取值错误');
    }
    if (type === 'string' && key !== 'q' && !value.trim()) throw Error(key + ' 不能为空');
    if (maxLength && [...value].length > maxLength) throw Error(key + ' 最多 ' + maxLength + ' 字');
    if (type === 'string' && (!value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)
        || (key !== 'body' && /[\r\n\t\u2028\u2029]/u.test(value)))) throw Error(key + ' 含无效字符');
    data[key] = value;
  }
  if (action === 'switch' && data.enabled == null && data.contributing == null) throw Error('请指定开关');
  if ((action === 'read' || action === 'hide') && !data.id) throw Error('请指定 id');
  if (action === 'publish' && (!data.cover || !data.body)) throw Error('请填写 cover 和 body');
  return data;
}
