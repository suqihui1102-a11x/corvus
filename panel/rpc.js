export let accountEpoch = 0
export class StaleAccount extends Error {}
export function cleanInput(value) {
  if (Array.isArray(value)) return value.filter(v => v !== undefined).map(cleanInput)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, cleanInput(v)]))
  }
  return value
}
export async function rpc(method, input, options) {
  const epoch = accountEpoch
  try {
    const bridge = window.orca?.plugin
    if (!bridge) throw new Error('请在 Orca 侧栏中连接 Corvus Worker')
    const name = 'corvus.' + method
    // 带超时的无参调用需要占用第二个参数位；用 JSON null 表示空载荷。
    if (options) return await bridge.request(name,cleanInput(input ?? null),options)
    return input === undefined ? await bridge.request(name) : await bridge.request(name,cleanInput(input))
  } finally {
    if (accountEpoch !== epoch) throw new StaleAccount()
  }
}
export function subscribe(handler) {
  const events = ['status', 'tasks.changed', 'memories.changed', 'dreaming.changed', 'feishu.changed', 'feishu.accountChanged']
  const disposables = events.map(event => window.orca.plugin.on('corvus.' + event, payload => {
    if (event === 'feishu.accountChanged') accountEpoch++
    handler(event, payload)
  }))
  return () => disposables.forEach(sub => sub.dispose())
}
