export function withUiRequestTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 10000): Promise<T> {
  if (typeof setTimeout !== 'function' || typeof clearTimeout !== 'function') return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时，请重试。`)), timeoutMs)
    promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}
