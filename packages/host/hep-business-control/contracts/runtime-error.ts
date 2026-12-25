type ControlError = Error & { code: string; httpStatus: number }
const symbol = Symbol.for('harness.platform.business-control-error.v1')
const globals = globalThis as typeof globalThis & {
  [symbol]?: new (code: string, message: string, httpStatus?: number, options?: ErrorOptions) => ControlError
}

export const BusinessControlError = globals[symbol] ??= class BusinessControlError extends Error {
  code: string
  httpStatus: number

  constructor(code: string, message: string, httpStatus = 403, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.httpStatus = httpStatus
    this.name = 'BusinessControlError'
  }
}
