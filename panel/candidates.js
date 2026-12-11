import { rpc } from './rpc.js'

export async function fullCandidateText(row) {
  const chunks = []
  let page = 0, result
  do {
    result = await rpc('candidates.text',{id:row.id,project_slug:row.project_slug,page:page++})
    chunks.push(result.text)
  } while (result.has_more)
  return chunks.join('')
}
