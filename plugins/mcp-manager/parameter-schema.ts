export type Schema = Record<string, any>
export const absent = Symbol('未填写')
export const has = (value: any, key: string) => Object.prototype.hasOwnProperty.call(value, key)
export const object = (value: any): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value)
export const schemaType = (schema: Schema) => schema.type ?? (schema.properties ? 'object' : undefined)
export const complex = (schema: Schema) => ['$ref', 'oneOf', 'anyOf', 'allOf', 'not', 'if'].some(key => has(schema, key))
export const clone = (value: any) => JSON.parse(JSON.stringify(value))
const same = (left: any, right: any): boolean => left === right || Array.isArray(left) && Array.isArray(right)
  && left.length === right.length && left.every((item, i) => same(item, right[i]))
  || object(left) && object(right) && Object.keys(left).length === Object.keys(right).length
  && Object.keys(left).every(key => has(right, key) && same(left[key], right[key]))

function check(schema: Schema, value: any, name: string, errors: string[], depth = 0) {
  if (depth > 20 || !object(schema)) return
  const type = schemaType(schema)
  const types = Array.isArray(type) ? type : type ? [type] : []
  const matches = (kind: string) => kind === 'null' ? value === null : kind === 'array' ? Array.isArray(value)
    : kind === 'object' ? object(value) : kind === 'integer' ? Number.isInteger(value)
      : kind === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === kind
  if (types.length && !(value === null && schema.nullable) && !types.some(matches)) {
    errors.push(`${name}：需要${types.join(' / ')}类型`); return
  }
  if (has(schema, 'const') && !same(value, schema.const)) errors.push(`${name}：必须使用声明的固定值`)
  if (Array.isArray(schema.enum) && !schema.enum.some((item: any) => same(item, value))) errors.push(`${name}：请选择允许的取值`)
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && [...value].length < schema.minLength) errors.push(`${name}：至少${schema.minLength}个字符`)
    if (typeof schema.maxLength === 'number' && [...value].length > schema.maxLength) errors.push(`${name}：最多${schema.maxLength}个字符`)
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${name}：不能小于${schema.minimum}`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${name}：不能大于${schema.maximum}`)
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) errors.push(`${name}：必须大于${schema.exclusiveMinimum}`)
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) errors.push(`${name}：必须小于${schema.exclusiveMaximum}`)
  }
  if (object(value)) {
    for (const key of schema.required ?? []) if (!has(value, key)) errors.push(`${name === '参数' ? '' : `${name}.`}${key}：必填`)
    for (const [key, item] of Object.entries(value)) {
      const child = schema.properties?.[key]
      if (child) check(child, item, name === '参数' ? key : `${name}.${key}`, errors, depth + 1)
      else if (schema.additionalProperties === false) errors.push(`${name}.${key}：未定义的字段`)
      else if (object(schema.additionalProperties)) check(schema.additionalProperties, item, `${name}.${key}`, errors, depth + 1)
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${name}：至少${schema.minItems}项`)
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${name}：最多${schema.maxItems}项`)
    if (object(schema.items)) value.forEach((item, i) => check(schema.items, item, `${name}[${i + 1}]`, errors, depth + 1))
  }
}

function accepts(schema: Schema, value: unknown) {
  const errors: string[] = []
  check(schema, value, '参数', errors)
  return errors.length === 0
}

function declaredValue(schema: Schema, { fixed, examples }: { fixed: boolean; examples: boolean }) {
  const candidates = [has(schema, 'default') ? schema.default : absent, fixed && has(schema, 'const') ? schema.const : absent,
    ...(examples ? [...(Array.isArray(schema.examples) ? schema.examples : []), ...(has(schema, 'example') ? [schema.example] : [])] : [])]
  for (const candidate of candidates) {
    if (candidate !== absent && candidate !== undefined && accepts(schema, candidate)) return candidate
  }
  return absent
}

export function seed(schema: Schema, required = false, depth = 0): any {
  if (!object(schema) || depth > 20) return absent
  const declared = declaredValue(schema, { fixed: true, examples: required })
  if (declared !== absent) return clone(declared)
  if (required && !complex(schema) && schemaType(schema) === 'object') {
    const value: Record<string, any> = {}
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      const initial = seed(child as Schema, (schema.required ?? []).includes(name), depth + 1)
      if (initial !== absent) Object.defineProperty(value, name, { value: initial, enumerable: true, configurable: true, writable: true })
    }
    if (Object.keys(value).length) return value
  }
  return absent
}

/** 自动准备已声明的值；没有依据的业务输入留给用户填写。 */
export function initialArguments(schema: Schema = {}): string {
  const value = seed(schema, true)
  return JSON.stringify(object(value) ? value : {}, null, 2)
}

function templateValue(schema: Schema, example: unknown, required: boolean, depth: number): unknown {
  if (!object(schema) || depth > 20) return null
  const declared = declaredValue(schema, { fixed: required, examples: required })
  if (object(schema.properties) && (declared === absent || object(declared))) {
    const fields = Object.entries(schema.properties).map(([name, field]) => {
      const sample = object(declared) && has(declared, name) ? declared[name]
        : object(example) && has(example, name) ? example[name] : absent
      return [name, templateValue(field, sample, required && (schema.required ?? []).includes(name), depth + 1)]
    })
    return { ...(object(declared) ? declared : {}), ...Object.fromEntries(fields) }
  }
  const value = declared === absent && example !== absent && accepts(schema, example) ? example : declared
  if (object(schema.items?.properties) && (value === absent || Array.isArray(value))) {
    const items = Array.isArray(value) ? value : [absent]
    return items.map(item => templateValue(schema.items, item, required, depth + 1))
  }
  return value === absent ? null : value
}

/** 组合测试用完整参数模板。缺少默认值或示例时用 null 标记待填项。 */
export function completeArgumentTemplate(schema: Schema, example: Record<string, unknown>): string {
  const value = templateValue(schema, example, true, 0)
  return JSON.stringify(object(value) ? value : {}, null, 2)
}

function omitUnfilledValue(schema: Schema, value: unknown, depth: number): unknown {
  if (!object(schema) || depth > 20) return value
  if (value === null && !accepts(schema, null)) return absent
  if (Array.isArray(value) && object(schema.items?.properties)) {
    const items = value.map(item => omitUnfilledValue(schema.items, item, depth + 1)).filter(item => item !== absent)
    return value.length && !items.length ? absent : items
  }
  if (!object(schema.properties) || !object(value)) return value
  const fields = Object.entries(value).map(([name, item]) => [name,
    has(schema.properties, name) ? omitUnfilledValue(schema.properties[name], item, depth + 1) : item] as const)
  const filled = fields.filter(([, item]) => item !== absent)
  if (fields.length && !filled.length) return absent
  return Object.fromEntries(filled)
}

/** 省略模板中尚未填写的字段，保留 Schema 允许的 null 和用户输入的其他值。 */
export function omitUnfilledArguments(schema: Schema, value: Record<string, unknown>): Record<string, unknown> {
  const filled = omitUnfilledValue(schema, value, 0)
  return object(filled) ? filled : {}
}

export function parameterErrors(schema: Schema = {}, text: string): string[] {
  let value: any
  try { value = JSON.parse(text) } catch { return ['参数 JSON 无法解析，请检查括号、引号和逗号。'] }
  if (!object(value)) return ['调用参数必须是 JSON 对象。']
  const errors: string[] = []
  check(schema, value, '参数', errors)
  return errors
}
