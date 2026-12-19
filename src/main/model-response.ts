import { modelFetch } from './model-session'

export class IncompleteReply extends Error {}
export class ModelRequestError extends Error {
  constructor(readonly status: number, readonly detail: string) {
    super('本地模型请求失败 ' + status + '：' + detail)
  }
}

type Message = { content?: string; tool_calls?: unknown[] }
interface Envelope {
  done?: boolean
  done_reason?: string
  error?: string
  message?: Message
  response?: string
}

// Both /api/chat and /api/generate are non-streaming here. A valid-looking
// fragment must never authorize tool input when the enclosing turn failed.
export async function modelReply(endpoint: string, payload: object, signal: AbortSignal): Promise<Message> {
  signal.throwIfAborted()
  const response = await modelFetch(endpoint, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, stream: false })
  })
  signal.throwIfAborted()
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400)
    signal.throwIfAborted()
    throw new ModelRequestError(response.status, detail)
  }
  const body = await response.json() as Envelope
  signal.throwIfAborted()
  if (!body || typeof body !== 'object' || body.error) throw new Error('本地模型返回失败，请重试')
  if ((body.done !== undefined && body.done !== true) || (body.done_reason && body.done_reason !== 'stop'))
    throw new IncompleteReply('模型输出未完成，请缩小任务后重试')
  const message = new URL(endpoint).pathname === '/api/generate' ? { content: body.response } : body.message
  if (!message || (message.content != null && typeof message.content !== 'string') ||
      (message.tool_calls != null && !Array.isArray(message.tool_calls)) ||
      (typeof message.content !== 'string' && !message.tool_calls?.length))
    throw new Error('本地模型回复格式无效，请重试')
  return message
}
