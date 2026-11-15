// 所有业务 Web 实例共用的更新提示抑制：保留后台检查和设置页手动更新入口，
// 仅用同一槽位 ID 的低优先级空贡献替换全局自动弹窗。
window.__ModuleLoader__.load({
  id: 'dsh-web-suppress-plugin-update',
  factory() {
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'dsh-codex-connect-update', priority: -100,
        }, () => null)), 'dsh-web-suppress-plugin-update: suppress automatic update notice')
      },
    }
  },
})
