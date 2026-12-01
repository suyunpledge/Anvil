import { $, el } from './core'
import { allTabs, hasUnsavedTabs, isDirty, saveAll, type Tab } from './editor'

export function initCloseReview(): void {
  const dialog = $('close-review') as HTMLDialogElement
  const error = $('close-review-error')
  const stay = $('close-stay') as HTMLButtonElement
  const save = $('close-save') as HTMLButtonElement
  const discard = $('close-discard') as HTMLButtonElement
  let action: 'close' | 'reload' = 'close'
  let approved = new Map<Tab, number>()

  function listFiles(): void {
    const files = allTabs().filter(isDirty)
    $('close-review-files').replaceChildren(...files.map(tab => el('li', '', tab.path)))
  }

  window.addEventListener('beforeunload', event => {
    const changed = allTabs().some(tab => isDirty(tab) && approved.get(tab) !== tab.model.getAlternativeVersionId())
    approved.clear()
    if (changed) {
      event.preventDefault()
      event.returnValue = false
    }
  })
  window.ide.onReviewUnload(request => {
    if (dialog.open) return
    action = request
    const verb = request === 'close' ? '退出' : '重新加载'
    save.textContent = '保存并' + verb
    discard.textContent = '放弃并' + verb
    error.textContent = ''
    listFiles()
    dialog.showModal()
    stay.focus()
  })

  function resume(): void {
    dialog.close()
    window.ide.resumeUnload(action)
  }

  stay.onclick = () => dialog.close()
  dialog.addEventListener('cancel', event => { if (save.disabled) event.preventDefault() })
  discard.onclick = () => {
    approved = new Map(allTabs().filter(isDirty).map(tab => [tab, tab.model.getAlternativeVersionId()]))
    resume()
  }
  save.onclick = async () => {
    save.disabled = stay.disabled = discard.disabled = true
    try {
      await saveAll()
      if (hasUnsavedTabs()) throw new Error('文件在保存期间发生了修改，请再次保存')
      resume()
    } catch (reason) {
      error.textContent = reason instanceof Error ? reason.message : String(reason)
      listFiles()
    } finally { save.disabled = stay.disabled = discard.disabled = false }
  }
}
