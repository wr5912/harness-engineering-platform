/** 研究版本的当前操作已由业务仓 Harness 与 Git tag 取代。 */
export function retiredResearchAction(action: string): boolean {
  if (['compute-variants/list', 'compute-variants/resolve', 'compute-variants/status', 'compute-variants/finalize',
    'compute-variants/register', 'compute-variants/rename'].includes(action)) return false
  return /^(?:versions\/|features\/|fusion\/|compute-variants\/|migrations\/|research\/validate$|decision\/(?:preview|update)$)/.test(action)
    || ['create', 'new', 'assets/diff'].includes(action)
}
