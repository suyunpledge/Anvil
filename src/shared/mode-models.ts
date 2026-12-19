export const sparkV3 = 'spark-x2.6-4b-agent-directory-work-v3:q4_k_m'
export const qwenV8 = 'anvil-work-qwen3-5:4b-claude-v8'

export function isModeModel(name:string) {
  return name === sparkV3 || name === qwenV8
}

// V8 still misses semantic selections. Keep Work's earlier preference until it passes.
export const modeDefaults: Record<'code'|'work',string> = { code:sparkV3, work:'' }
export function selectedModel(mode:'code'|'work',available:string[],saved:string|null,legacy:string|null) {
  const fallback=available.filter(name=>name!==qwenV8)
  return [saved,modeDefaults[mode],legacy,...fallback].find((s):s is string=>!!s && available.includes(s)) ?? ''
}
