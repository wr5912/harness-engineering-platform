import type { Context } from '@deepseek-ai/cordis'
import type { BoundActions } from '@deepseek-ai/dsh-client-store'
import type { FilesInjected } from '@deepseek-ai/dsh-client-ui-sidebar-files/client'
import type { InjectFace, PropsLocale, PropsRuntime, SlotFactoryMap } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { IconEyeOffOutlineRegular, IconEyeOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'

export const inject = ['slots']
type FilesStore = SlotFactoryMap['sidebar.files.navigator']['store']
type Props = PropsRuntime<'sidebar.right.tab.files.actions'> & InjectFace<FilesInjected> & PropsLocale<'sidebarFiles'>

function HiddenFilesToggle({ absolutePath, useSearchPreferences, setSearchPreferences, t }: Props) {
  const shown = useSearchPreferences(absolutePath)?.showHidden === true
  const label = t('search.showHidden')
  return <Tooltip label={label} side="bottom" delayMs={500}>
    <button type="button" aria-label={label} aria-pressed={shown} data-workspace-files-show-hidden
      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28,
        border: 0, borderRadius: 4, background: 'transparent', color: 'inherit', cursor: 'pointer' }}
      onClick={() => setSearchPreferences(absolutePath, { showHidden: !shown })}>
      {shown ? <IconEyeOutlineRegular /> : <IconEyeOffOutlineRegular />}
    </button>
  </Tooltip>
}

export function apply(ctx: Context): void {
  ctx.slots.inject('sidebar.right.tab.files.actions', () => {
    // 复用文件页公开注册的同一个 Store 和 Face，树、搜索栏与顶部开关共用原生偏好。
    const native = ctx.slots.entriesOfSlot('sidebar.right.pane.tab')
      .find(entry => entry.options.key === '@deepseek-ai/dsh-client-ui-sidebar-files')
    if (!native?.store || !native.inject) throw new Error('工作区文件开关无法装载：原生文件页缺少 Store 或偏好设置接口')
    return ctx.slots.register({
      name: 'sidebar.right.tab.files.actions', id: 'workspace-hidden-files', order: -10, locale: 'sidebarFiles',
      store: native.store as FilesStore,
      inject: native.inject as unknown as (sessionId: SessionId, actions: BoundActions<FilesStore>) => FilesInjected,
    }, HiddenFilesToggle)
  })
}
