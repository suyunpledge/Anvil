// Code, Work and single-file chat share one authorization context. Revocation
// invalidates the active operation immediately, but keeps its slot until cleanup.
export class AgentTasks {
  private active?: { controller: AbortController; generating: boolean }

  cancelGeneration() {
    if (this.active?.generating) this.cancel('已取消本轮生成')
  }

  cancel(reason: string) {
    this.active?.controller.abort(new Error(reason))
  }

  async run<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<T> {
    if (this.active) throw new Error('请等待当前操作完成')
    const task = new AbortController()
    this.active = { controller: task, generating: timeoutMs !== undefined }
    const timer = timeoutMs && setTimeout(() => {
      task.abort(new Error('本轮任务超过 ' + timeoutMs / 1000 + ' 秒，已停止'))
    }, timeoutMs)
    try {
      const result = await operation(task.signal)
      task.signal.throwIfAborted()
      return result
    } catch (error) {
      task.signal.throwIfAborted()
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      this.active = undefined
    }
  }
}
