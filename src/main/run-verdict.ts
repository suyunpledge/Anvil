import type { RunVerdict } from '../shared/types'

export function compareOutput(expected: string, actual: string): RunVerdict {
  const lines = (text: string): string[] => text === '' ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  const want = lines(expected), got = lines(actual)
  const display = (value?: string): string => value === undefined ? '〈无此行〉' : JSON.stringify(value.slice(0, 200)) + (value.length > 200 ? '…' : '')
  for (let i = 0; i < Math.max(want.length, got.length); i++) {
    if (want[i] !== got[i]) return { passed: false, message: '第 ' + (i + 1) + ' 行不同\n预期 ' + display(want[i]) + '\n实际 ' + display(got[i]) }
  }
  return { passed: true, message: '标准输出与预期一致' }
}
