import { registerHooks } from 'node:module'

const source = new URL('../../../../../../runtime/hep-business-runtime/adapter/standalone/bootstrap.mts', import.meta.url).href
const yaml = import.meta.resolve('js-yaml')
const sourceDependencies = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === 'js-yaml' && context.parentURL === source ? yaml : specifier, context)
  },
})

export const standaloneBootstrap = await import(source).finally(() => sourceDependencies.deregister())
