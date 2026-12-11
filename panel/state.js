export const memoryState = () => ({
  project: '', manual: false, query: '', scope: 'all', search: null, searchTicket: null,
  ledger: null, candidates: null, summary: null, summaryEdit: null, composer: false, replacement: null,
  entities: null, entityEdit: null, candidateEdit: null, expanded: new Map(), dream: null
})
const initial = () => ({
  tab: 'now', mode: 'work', filter: 'all', days: 7, metrics: null,
  status: null, projects: [], digest: null, feishu: null, tasks: [], runs: [], challenges: [],
  triageLimit: 20, outboundLimit: 20, codes: new Map(), outboundEdits: new Map(), fullDrafts: new Map(),
  memory: memoryState(), remotePairing: null, submittingGuidance: null, guidanceDrafts: new Map(),
  settings: { feishuDraft: {}, clearAppSecretFor: null, clearApiKeys: new Set(), providerDraft: null, digestDraft: null, providers: null,
    digestConfig: null, chatQuery: '', chats: [], sessions: [], hook: '', rollover: null, dream: null },
  rejected: new Set(), stack: [], palette: null, busy: false, errors: new Map()
})
export const state = initial()
export function resetAccount() {
  Object.assign(state, initial(), { tab: state.tab })
}
export const drawer = () => state.stack.at(-1)
export const triage = id => state.feishu?.triage.find(item => item.id === id)
export const projectName = slug => state.projects.find(project => project.slug === slug)?.name || slug || '未归属项目'
export function liveDraft(item) {
  const full = state.fullDrafts.get(item.id)
  return full && (full.version ?? 0) === (item.version ?? 0) && full.status === item.status ? full : item
}
let renderer
let queued = false
export function setRenderer(fn) { renderer = fn }
export function schedule() {
  if (queued) return
  queued = true
  queueMicrotask(() => { queued = false; renderer() })
}

// 保留同一条目和输入节点。输入法组合、选区、原生 details 展开和滚动位置由浏览器维护。
function key(node) {
  const d = node.dataset
  if (!d) return ''
  return d.key ?? (d.field ? JSON.stringify([d.field, d.id]) : d.action ? JSON.stringify([d.action, d.id]) : '')
}
function patch(parent, next) {
  const old = [...parent.childNodes]
  const keyed = new Map(old.filter(n => key(n)).map(n => [key(n), n]))
  let at = parent.firstChild
  for (const fresh of [...next.childNodes]) {
    const id = key(fresh)
    const node = id ? keyed.get(id) : at && !key(at) ? at : null
    if (!node || node.nodeName !== fresh.nodeName || node.namespaceURI !== fresh.namespaceURI) {
      parent.insertBefore(fresh, at)
      continue
    }
    if (node !== at) parent.insertBefore(node, at)
    if (node.nodeType === 3) {
      if (node.data !== fresh.data) node.data = fresh.data
    } else {
      // 设置表单由草稿驱动。浏览器不会把 value 属性的变更同步到已编辑过的控件。
      const controlled = node.matches('select,input:not([type=password])') && node.closest('[data-model]')
      const nextValue = controlled && fresh.value
      const nextChecked = controlled && fresh.checked
      for (const attr of [...node.attributes]) {
        if (!fresh.hasAttribute(attr.name) && !(node.tagName === 'DETAILS' && attr.name === 'open')) node.removeAttribute(attr.name)
      }
      for (const attr of fresh.attributes) if (node.getAttribute(attr.name) !== attr.value) node.setAttribute(attr.name, attr.value)
      if (node.tagName === 'TEXTAREA') {
        if (node.defaultValue !== fresh.defaultValue) node.defaultValue = fresh.defaultValue
      } else if (!node.isEqualNode(fresh)) patch(node, fresh)
      if (controlled && node.type === 'checkbox') node.checked = nextChecked
      else if (controlled && node.value !== nextValue) node.value = nextValue
    }
    at = node.nextSibling
  }
  while (at) { const nextNode = at.nextSibling; at.remove(); at = nextNode }
}
export function syncOutboundTextareas(root, editing) {
  for (const node of root.querySelectorAll('textarea[data-outbound-content]')) {
    if (node === editing || node === document.activeElement) continue
    const text = state.outboundEdits.get(node.dataset.outboundContent)?.text ?? node.defaultValue
    if (node.value !== text) node.value = text
  }
}
const previous = new WeakMap()
export function renderInto(element, html) {
  if (previous.get(element) === html) return syncOutboundTextareas(element)
  const focused = element.contains(document.activeElement) ? document.activeElement : null
  const selection = focused && typeof focused.selectionStart === 'number'
    ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null
  const template = document.createElement('template')
  template.innerHTML = html
  patch(element, template.content)
  if (focused?.isConnected && document.activeElement !== focused) {
    focused.focus({ preventScroll:true })
    if (selection) focused.setSelectionRange(...selection)
  }
  syncOutboundTextareas(element)
  previous.set(element, html)
}
export function toast(message) {
  const item = document.createElement('div')
  item.className = 'toast'
  item.textContent = message
  document.querySelector('#toasts').replaceChildren(item)
  setTimeout(() => item.remove(), 5200)
}
