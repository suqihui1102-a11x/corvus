import { escapeHtml as e } from './format.js'
import { state } from './state.js'

export function options(choices, value) {
  return choices.map(choice => {
    const [id, label] = Array.isArray(choice) ? choice : [choice, choice]
    return `<option value="${e(id)}"${id === value ? ' selected' : ''}>${e(label)}</option>`
  }).join('')
}
export function projects(value, emptyLabel) {
  const rows = new Map(state.projects.map(p => [p.slug, p.name || p.slug]))
  if (!rows.has('personal')) rows.set('personal', 'personal')
  if (value && !rows.has(value)) rows.set(value, value)
  return options([...(emptyLabel ? [['', emptyLabel]] : []), ...rows], value)
}
function control(label, content) {
  return `<label class="fld"><span>${e(label)}</span>${content}</label>`
}
export function input(label, name, value, type = 'text', attrs = '') {
  return control(label, `<input data-field="${e(name)}" type="${e(type)}" ${attrs} ${type === 'password' ? 'autocomplete="new-password"' : `value="${e(value)}"`}>`)
}
export function select(label, name, markup) {
  return control(label, `<select data-field="${e(name)}">${markup}</select>`)
}
export function check(label, name, value) {
  return control(label, `<input class="switch" type="checkbox" data-field="${e(name)}"${value ? ' checked' : ''}>`)
}
export function area(label, name, value) {
  return `<label class="long-field">${e(label)}<textarea rows="3" data-field="${e(name)}">${e(value)}</textarea></label>`
}
export const field = (root, name) => root.querySelector(`[data-field="${name}"]`)
