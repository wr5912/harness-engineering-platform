import { connectionIssue } from './connection.ts'
import { copyText } from './clipboard.ts'
import { inspectOpenApiTemplate, matchResourceAddress, resourceAddressIdentity, templateSchemaSignature } from './resource-address.ts'
import { createParameterEditor, initialArguments, parameterErrors, templateParameterSchema } from './debug-parameters.tsx'

// 平台页面与原生 DSH 插件从各自宿主传入 React。
export function createManager(React: any) {
    const { useEffect, useState } = React
    const ParameterEditor = createParameterEditor(React)
    const allMcpIds: (id?: string) => boolean = () => true
    const compositionTools = server => [
      ...(server.publishedTools ?? []).map(tool => ({ ...tool, originLabel: '已发布编排' })),
      ...(server.builtinTools ?? []).map(tool => ({ ...tool, originLabel: '平台内置 · 运行查询' })),
    ].map(tool => ({ ...tool, name: tool.toolName || tool.name }))
    const emptyServer = () => ({ id: '', description: '', specUrl: '', insecureSkipVerify: true, authType: 'credential',
      apiKey: '', authHeader: 'Authorization', loginUrl: '', loginUsername: '', loginPassword: '', loginTokenPath: '',
      enabled: true, tools: { mode: 'all', names: [] } })
    const commonHeaders = ['Authorization', 'X-API-Key', 'Api-Key', 'X-Auth-Token']
    const emptyGroup = () => ({ id: '', members: [] })
    const duplicateMemberIds = members => [...new Set(members.map(member => member.serverId)
      .filter((serverId, index, ids) => ids.indexOf(serverId) !== index))]
    const button = (label, action, disabled = false) => <button type="button" onClick={action} disabled={disabled}>{label}</button>
    const openApiSummary = discovery => discovery.availableOperations
      ? `已接入 ${discovery.availableOperations} 个接口，已跳过 ${discovery.skippedOperations.length} 个接口。`
      : `无可用接口，已跳过 ${discovery.skippedOperations.length} 个接口。`
    const openApiDiagnostics = discovery => discovery && <div aria-label="OpenAPI 接口解析结果">
      <p className="mcp-muted" role="status">{openApiSummary(discovery)}</p>
      {discovery.skippedOperations.length > 0 && <details className="mcp-section">
        <summary>查看已跳过接口（{discovery.skippedOperations.length}）</summary>
        <ul className="mcp-catalog">{discovery.skippedOperations.map(operation => <li key={`${operation.method}:${operation.path}`}>
          <strong>{operation.method} {operation.path}</strong>
          <small>{operation.reason}</small>
          <small>{operation.parameters?.map(parameter => `${parameter.name} (${parameter.in}/${parameter.type})`).join('、') || operation.mediaTypes?.join('、')}</small>
          <small>operationId: {operation.operationId}</small>
        </li>)}</ul>
      </details>}
    </div>
    const styles = `
      .mcp-manager{--mcp-ink:var(--hep-text,var(--dsw-alias-label-primary,#20344c));--mcp-muted:var(--hep-muted,var(--dsw-alias-label-secondary,#607186));--mcp-line:var(--hep-border,var(--dsw-alias-border-l3,#dfe6ee));--mcp-tint:var(--hep-surface-muted,color-mix(in srgb,var(--mcp-surface) 96%,#0075ca));--mcp-blue:var(--hep-primary,#0075ca);--mcp-link:var(--hep-link,#0075ca);--mcp-surface:var(--hep-surface,var(--dsw-alias-bg-layer-1,#fff));--mcp-active:var(--hep-primary-soft,color-mix(in srgb,var(--mcp-surface) 92%,var(--mcp-blue)));width:100%;max-width:1200px;margin:20px auto 40px;color:var(--mcp-ink);font-size:14px;line-height:1.6}
      body[data-ds-dark-theme] .mcp-manager{--mcp-link:var(--hep-link,var(--dsw-alias-link,#7aaaff))}
      .mcp-manager *{box-sizing:border-box}
      .mcp-loading-indicator{display:inline-block;width:16px;height:16px;border:2px solid var(--mcp-line);border-top-color:var(--mcp-blue);border-radius:50%;animation:mcp-loading-spin .8s linear infinite}
      @keyframes mcp-loading-spin{to{transform:rotate(360deg)}}
      @media(prefers-reduced-motion:reduce){.mcp-loading-indicator{animation:none}}
      .mcp-manager button,.mcp-manager input,.mcp-manager select{font:inherit}
      .mcp-manager button{cursor:pointer;min-height:40px;padding:8px 12px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-surface);color:var(--mcp-ink);line-height:1.4;transition:background var(--hep-motion-fast,140ms),border-color var(--hep-motion-fast,140ms),box-shadow var(--hep-motion-fast,140ms),transform var(--hep-motion-fast,140ms)}
      .mcp-manager button:hover:not(:disabled){background:var(--mcp-tint);border-color:color-mix(in srgb,var(--mcp-blue) 32%,var(--mcp-line))}
      .mcp-manager button:active:not(:disabled){transform:translateY(1px)}
      .mcp-manager button:disabled{cursor:not-allowed;opacity:.5}
      .mcp-manager :is(button,input,select,summary):focus-visible{outline:2px solid var(--mcp-blue);outline-offset:3px}
      .mcp-manager .mcp-toolbar{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:24px;padding:20px 24px;background:var(--mcp-tint);border:1px solid var(--mcp-line);border-radius:var(--hep-radius,12px)}
      .mcp-manager .mcp-toolbar strong{display:block;font-size:14px}.mcp-manager .mcp-toolbar p{margin:4px 0 0;color:var(--mcp-muted)}
      .mcp-manager .mcp-primary{border-color:var(--mcp-blue);background:var(--mcp-blue);color:#fff;padding:9px 16px;font-weight:600;white-space:nowrap}
      .mcp-manager .mcp-primary:hover:not(:disabled){background:var(--hep-primary-hover,#0063ab);border-color:var(--hep-primary-hover,#0063ab)}
      .mcp-manager .mcp-shell{min-width:0}
      .mcp-manager .mcp-tabs{display:flex;gap:24px;margin-bottom:24px;border-bottom:1px solid var(--mcp-line);overflow-x:auto}
      .mcp-manager .mcp-tabs button{border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--mcp-muted);padding:12px 0;white-space:nowrap;font-weight:500}
      .mcp-manager .mcp-tabs button[aria-current=page]{border-color:var(--mcp-blue);color:var(--mcp-link);font-weight:600}
      .mcp-manager .mcp-tabs small{margin-left:6px;padding:2px 6px;border-radius:6px;background:var(--mcp-tint);color:inherit;font-size:12px;font-variant-numeric:tabular-nums}
      .mcp-manager .mcp-content{min-width:0}
      .mcp-manager h3{margin:0;color:var(--mcp-ink);line-height:1.4;overflow-wrap:anywhere;font-size:16px}
      .mcp-manager .mcp-muted{color:var(--mcp-muted);line-height:1.6;overflow-wrap:anywhere}
      .mcp-manager .mcp-layout{display:grid;grid-template-columns:258px minmax(0,1fr);gap:24px;align-items:start}
      .mcp-manager .mcp-card{min-width:0;border:1px solid var(--mcp-line);border-radius:var(--hep-radius,12px);background:var(--mcp-surface);padding:24px}
      .mcp-manager .mcp-sidebar{padding:18px;background:var(--mcp-surface)}
      .mcp-manager .mcp-list-item{display:block;width:calc(100% + 20px);margin:6px 0 0 -10px;padding:13px 11px;border-color:transparent;border-radius:9px;background:transparent;text-align:left;color:var(--mcp-ink)}
      .mcp-manager .mcp-list-item:hover:not(:disabled){background:var(--mcp-tint);border-color:transparent}.mcp-manager .mcp-list-item[aria-current=true]{background:var(--mcp-active);border-color:color-mix(in srgb,var(--mcp-blue) 20%,var(--mcp-line));color:var(--mcp-ink)}
      .mcp-manager .mcp-service-title{display:block;overflow-wrap:anywhere;font-size:13px;font-weight:600;line-height:1.4}.mcp-manager .mcp-service-desc{display:block;margin-top:4px;color:var(--mcp-muted);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
      .mcp-manager .mcp-service-badge{display:inline-flex;align-items:center;gap:6px;margin-top:8px;padding:4px 8px;border-radius:5px;background:var(--mcp-tint);color:var(--mcp-muted);font-size:11px;font-weight:600;line-height:1.5;white-space:normal}
      .mcp-manager .mcp-service-badge::before{content:'';width:5px;height:5px;flex:none;border-radius:50%;background:currentColor}.mcp-manager .mcp-service-badge[data-state=verified]{background:color-mix(in srgb,var(--mcp-surface) 90%,var(--hep-success,#176c3c));color:var(--hep-success,#176c3c)}.mcp-manager .mcp-service-badge[data-state=failed]{background:color-mix(in srgb,var(--mcp-surface) 90%,var(--hep-danger,#b42318));color:var(--hep-danger,#b42318)}.mcp-manager .mcp-service-badge[data-state=changed]{background:color-mix(in srgb,var(--mcp-surface) 90%,var(--hep-warning,#805200));color:var(--hep-warning,#805200)}
      .mcp-manager .mcp-service-search{display:grid;gap:6px;color:var(--mcp-muted);font-size:12px}.mcp-manager .mcp-service-search input{width:100%;min-height:40px;padding:8px 10px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-surface);color:var(--mcp-ink)}
      .mcp-manager .mcp-service-count{display:block;padding:15px 0 4px;color:var(--mcp-muted);font-size:11px}.mcp-manager .mcp-mobile-service-picker{display:none}
      .mcp-manager .mcp-service-facts{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:8px;color:var(--mcp-muted);font-size:12px}
      .mcp-manager .mcp-service-facts>span{overflow-wrap:anywhere}
      .mcp-manager .mcp-add{width:100%;margin-top:8px;border:1px dashed var(--mcp-line);background:transparent;color:var(--mcp-link);padding:10px;font-weight:500}
      .mcp-manager .mcp-card-head{display:flex;align-items:start;justify-content:space-between;gap:16px;flex-wrap:wrap;padding-bottom:20px;border-bottom:1px solid var(--mcp-line)}
      .mcp-manager .mcp-card-head>div{min-width:0}.mcp-manager .mcp-card-head p{margin:6px 0 0}.mcp-manager .mcp-card-head .mcp-switch{flex:none;margin:0}
      .mcp-manager .mcp-card-head .mcp-actions{margin:0}.mcp-manager .mcp-card-head .mcp-switch{align-self:center}
      .mcp-manager .mcp-service-summary{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:20px 0 16px}
      .mcp-manager .mcp-service-summary article{display:grid;align-content:start;gap:6px;min-width:0;padding:14px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-tint)}
      .mcp-manager .mcp-service-summary strong{font-size:16px;line-height:1.4;overflow-wrap:anywhere}.mcp-manager .mcp-service-summary small{color:var(--mcp-muted);font-size:12px;overflow-wrap:anywhere}
      .mcp-manager .mcp-service-scope{margin:0 0 16px;padding:12px 14px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-tint);color:var(--mcp-muted);font-size:12px}
      .mcp-manager .mcp-service-tabs{display:flex;gap:20px;overflow-x:auto;border-bottom:1px solid var(--mcp-line)}
      .mcp-manager .mcp-service-tabs button{flex:none;padding:12px 0;border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--mcp-muted)}
      .mcp-manager .mcp-service-tabs button[aria-current=page]{border-bottom-color:var(--mcp-blue);color:var(--mcp-link);font-weight:600}
      .mcp-manager .mcp-discovered-list{list-style:none;margin:16px 0 0;padding:0}.mcp-manager .mcp-discovered-list li{display:flex;align-items:start;justify-content:space-between;gap:16px;margin:0 0 12px;padding:16px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px)}
      .mcp-manager .mcp-discovered-list li>div{min-width:0;overflow-wrap:anywhere}.mcp-manager .mcp-discovered-list li p{margin:6px 0 0;font-size:12px}.mcp-manager .mcp-discovered-list li button{flex:none}
      .mcp-manager .mcp-section{padding-top:24px}.mcp-manager .mcp-section+.mcp-section{margin-top:24px;border-top:1px solid var(--mcp-line)}
      .mcp-manager .mcp-section h3{margin-bottom:16px}.mcp-manager .mcp-section>p{margin:0 0 16px}
      .mcp-manager .mcp-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start;gap:16px 24px}
      .mcp-manager label.mcp-field{display:grid;align-content:start;gap:8px;min-width:0;color:var(--mcp-ink);font-weight:500}
      .mcp-manager .mcp-field input,.mcp-manager .mcp-field select{width:100%;min-width:0;min-height:40px;padding:8px 12px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-surface);color:var(--mcp-ink);font-weight:400;transition:border-color var(--hep-motion-fast,140ms),box-shadow var(--hep-motion-fast,140ms)}
      .mcp-manager .mcp-field input:focus,.mcp-manager .mcp-field select:focus{border-color:var(--mcp-blue);box-shadow:0 0 0 3px var(--mcp-active)}
      .mcp-manager .mcp-tls-option>span{display:flex;align-items:center;gap:10px}
      .mcp-manager .mcp-tls-option input[type=checkbox]{width:20px;height:20px;min-height:20px;flex:none;padding:0;accent-color:var(--mcp-blue)}
      .mcp-manager .mcp-field small{font-size:12px;color:var(--mcp-muted);font-weight:400}
      .mcp-manager .mcp-check-info{display:grid;gap:3px;min-width:0}.mcp-manager .mcp-check-info small{overflow-wrap:anywhere}
      .mcp-manager .mcp-wide{grid-column:1/-1}.mcp-manager .mcp-switch,.mcp-manager .mcp-check{display:flex;align-items:center;gap:10px;cursor:pointer}
      .mcp-manager .mcp-switch input,.mcp-manager .mcp-check input{width:16px;height:16px;flex:none;accent-color:var(--mcp-blue)}
      .mcp-manager .mcp-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:20px}
      .mcp-manager .mcp-danger{color:var(--hep-danger,var(--dsw-alias-danger-text,#bd3a42));border-color:color-mix(in srgb,var(--hep-danger,var(--dsw-alias-danger-text,#bd3a42)) 25%,var(--mcp-line))}
      .mcp-manager .mcp-note{padding:16px;border-radius:var(--hep-control-radius,8px);background:var(--mcp-tint);color:var(--mcp-muted)}
      .mcp-manager .mcp-status{margin:0 0 20px;padding:12px 16px;border-left:3px solid var(--mcp-blue);border-radius:0 8px 8px 0;background:var(--mcp-active);color:var(--mcp-ink);overflow-wrap:anywhere}
      .mcp-manager .mcp-link{display:block;min-width:0;max-width:100%;overflow-wrap:anywhere;padding:10px 12px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-tint);color:var(--mcp-link)}
      .mcp-manager .mcp-copy-feedback{flex-basis:100%;min-width:0;margin:4px 0;color:var(--mcp-muted)}.mcp-manager .mcp-copy-feedback textarea{display:block;width:100%;margin-top:8px;padding:8px;color:var(--mcp-ink);background:var(--mcp-surface);border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px)}
      .mcp-manager .mcp-http-operation{font-size:12px;overflow-wrap:anywhere}.mcp-manager .mcp-http-operation strong{color:var(--mcp-link);margin-right:8px}
      .mcp-manager .mcp-server-tools{border-bottom:1px solid var(--mcp-line);margin-top:12px;background:var(--mcp-surface)}
      .mcp-manager .mcp-server-tools summary{display:flex;align-items:center;gap:8px;cursor:pointer;padding:12px 0;font-weight:500;list-style:none;overflow-wrap:anywhere}
      .mcp-manager .mcp-server-tools summary::-webkit-details-marker{display:none}.mcp-manager .mcp-server-tools summary::before{content:'▸';flex:none;color:var(--mcp-link);transition:transform var(--hep-motion-fast,140ms)}.mcp-manager .mcp-server-tools[open] summary::before{transform:rotate(90deg)}
      .mcp-manager .mcp-server-tools summary .mcp-muted{margin-left:auto;flex:none;font-size:12px}
      .mcp-manager .mcp-tool-body{padding:4px 0 16px}.mcp-manager .mcp-tool-body p{margin:0 0 12px}
      .mcp-manager .mcp-selection-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px 16px;margin-bottom:12px}.mcp-manager .mcp-selection-row>p{margin:0;min-width:0}
      .mcp-manager .mcp-selection-search{position:relative;flex:1 1 280px;min-width:0}.mcp-manager .mcp-selection-search input{width:100%;min-width:0;min-height:40px;padding:8px 44px 8px 12px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-surface);color:var(--mcp-ink)}
      .mcp-manager .mcp-selection-search input::-webkit-search-cancel-button{-webkit-appearance:none}.mcp-manager .mcp-selection-search button{position:absolute;right:0;top:0;width:40px;height:100%;min-height:40px;padding:0;border:0;background:transparent;font-size:22px}.mcp-manager .mcp-selection-search button:focus-visible{outline-offset:-4px}
      .mcp-manager .mcp-tool-body h4{margin:16px 0 6px;font-size:13px;line-height:1.4}
      .mcp-manager .mcp-tools{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;max-height:320px;overflow:auto;margin-top:12px}
      .mcp-manager .mcp-check{min-width:0;overflow-wrap:anywhere;padding:10px;border-radius:var(--hep-control-radius,8px);background:var(--mcp-tint);font-size:13px}
      .mcp-manager .mcp-operation{align-items:stretch;flex-direction:column;cursor:default}.mcp-manager .mcp-operation-options{display:flex;flex-wrap:wrap;gap:8px 16px}.mcp-manager .mcp-operation-options label{display:flex;align-items:center;gap:6px;cursor:pointer}
      .mcp-manager .mcp-result{max-height:420px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin:16px 0 0;padding:20px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-tint);color:var(--mcp-ink);font-size:13px;line-height:1.7}
      .mcp-manager .mcp-catalog{list-style:none;margin:0;padding:0}.mcp-manager .mcp-catalog li{padding:16px 0;border-top:1px solid var(--mcp-line);overflow-wrap:anywhere}.mcp-manager .mcp-catalog li:first-child{border-top:0}.mcp-manager .mcp-catalog strong{display:block}.mcp-manager .mcp-catalog small{display:block;margin-top:4px;color:var(--mcp-muted);font-size:12px}
      .mcp-manager .mcp-source{padding:16px 0;border-top:1px solid var(--mcp-line)}.mcp-manager .mcp-source:first-child{border-top:0}
      .mcp-manager .mcp-empty{text-align:center;padding:64px 24px;color:var(--mcp-muted)}.mcp-manager .mcp-empty strong{display:block;color:var(--mcp-ink);font-size:16px}
      @media(max-width:1000px){.mcp-manager .mcp-layout{grid-template-columns:220px minmax(0,1fr);gap:20px}}
      @media(max-width:760px){.mcp-manager .mcp-selection-search{flex-basis:100%}}
      @media(max-width:760px){.mcp-manager .mcp-toolbar{align-items:start;flex-direction:column;padding:16px}.mcp-manager .mcp-tabs{gap:20px}.mcp-manager .mcp-layout{grid-template-columns:minmax(0,1fr)}.mcp-manager .mcp-service-layout>.mcp-sidebar{display:none}.mcp-manager .mcp-mobile-service-picker{display:flex;align-items:end;gap:8px;min-width:0}.mcp-manager .mcp-mobile-service-picker label{display:grid;gap:5px;min-width:0;flex:1;color:var(--mcp-muted);font-size:12px}.mcp-manager .mcp-mobile-service-picker select{width:100%;min-width:0;min-height:44px;padding:8px;border:1px solid var(--mcp-line);border-radius:var(--hep-control-radius,8px);background:var(--mcp-surface);color:var(--mcp-ink)}.mcp-manager .mcp-service-summary{grid-template-columns:minmax(0,1fr)}.mcp-manager .mcp-card-head .mcp-actions{width:100%}.mcp-manager .mcp-card-head .mcp-actions>button{flex:1}.mcp-manager .mcp-fields,.mcp-manager .mcp-tools{grid-template-columns:minmax(0,1fr)}.mcp-manager .mcp-card{padding:16px}}
      @media(pointer:coarse){.mcp-manager button,.mcp-manager .mcp-field input,.mcp-manager .mcp-field select{min-height:44px}.mcp-manager .mcp-switch input,.mcp-manager .mcp-check input{width:20px;height:20px}}
      .mcp-manager .mcp-layout{grid-template-columns:224px minmax(0,1fr);gap:16px}.mcp-manager .mcp-sidebar{padding:16px}.mcp-manager .mcp-card{border-radius:10px;padding:18px}.mcp-manager .mcp-service-summary{display:flex;flex-wrap:wrap;gap:8px 20px;margin:0;padding:12px 0;background:var(--mcp-tint);border-bottom:1px solid var(--mcp-line)}.mcp-manager .mcp-service-summary article{display:flex;align-items:baseline;gap:7px;min-width:0;padding:0;border:0;background:transparent}.mcp-manager .mcp-service-summary strong{font-size:13px}.mcp-manager .mcp-service-summary small{font-size:12px}.mcp-manager .mcp-discovered-list li{border:0;border-bottom:1px solid var(--mcp-line);padding:14px 0;margin:0;border-radius:0}.mcp-manager .mcp-service-scope{border:0;background:transparent;padding:8px 0;font-size:12px}.mcp-manager .mcp-service-search{font-size:0;gap:0}.mcp-manager .mcp-service-search input{font-size:13px}.mcp-manager .mcp-list-item{border-radius:0;margin:8px -18px 0;width:calc(100% + 36px);padding:15px 16px;border-left:3px solid transparent}.mcp-manager .mcp-list-item[aria-current=true]{border-color:transparent;border-left-color:var(--mcp-blue)}
      .mcp-manager .mcp-debug-target{display:flex;align-items:center;gap:16px;flex-wrap:wrap}.mcp-manager .mcp-debug-target>.hep-search-select,.mcp-manager .mcp-debug-target>label{flex:1;min-width:200px}.mcp-manager .mcp-debug-target>div{min-width:0}.mcp-manager .mcp-debug-target small{display:block;overflow-wrap:anywhere;margin-top:4px}
      .mcp-manager .mcp-debug-selection{margin-top:16px}.mcp-manager .mcp-debug-selector{display:grid;gap:8px;margin-top:16px}.mcp-manager .mcp-debug-selector>.hep-search-select{display:block;width:100%}.mcp-manager .mcp-debug-selector>span{font-weight:500}.mcp-manager .mcp-debug-selection .mcp-service-tabs{margin-bottom:0}
      .mcp-manager .mcp-debug-description-text,.mcp-manager .mcp-debug-description p{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7;margin:12px 0 0}.mcp-manager .mcp-debug-description{margin-top:12px}.mcp-manager .mcp-debug-description summary{cursor:pointer;list-style:none}.mcp-manager .mcp-debug-description summary>span{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7}.mcp-manager .mcp-debug-description summary>small{display:block;color:var(--mcp-link);margin-top:6px;font-size:14px}.mcp-manager .mcp-debug-description[open] summary>span,.mcp-manager .mcp-debug-description[open] summary>small{display:none}.mcp-manager .mcp-debug-description[open] summary::after{content:'收起说明';color:var(--mcp-link)}
      .mcp-manager .mcp-debug-layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;margin-top:16px;align-items:start}.mcp-manager .mcp-debug-parameters>.mcp-field{margin-top:16px}.mcp-manager .mcp-debug-parameters textarea{width:100%;resize:vertical;font:12px/1.7 monospace;padding:12px;background:var(--hep-control-bg,var(--mcp-tint));border:1px solid var(--mcp-line);border-radius:8px;color:var(--mcp-ink)}.mcp-manager .mcp-debug-parameters .mcp-actions{margin-top:16px}.mcp-manager .mcp-debug-parameters .mcp-actions>button:first-child{background:var(--mcp-blue);border-color:var(--mcp-blue);color:#fff;font-weight:600}
      .mcp-manager .mcp-debug-schema{margin:16px 0 0;font-size:12px;color:var(--mcp-muted)}.mcp-manager .mcp-debug-schema summary{cursor:pointer;font-size:14px}.mcp-manager .mcp-debug-schema pre{max-height:320px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7;background:var(--mcp-tint);padding:12px;border-radius:8px}.mcp-manager .mcp-debug-result{min-height:280px}.mcp-manager .mcp-debug-result .mcp-result{margin-top:12px;border:0;padding:12px;max-height:560px;white-space:pre-wrap;font-size:12px}.mcp-manager .mcp-debug-result .mcp-empty{padding:64px 12px}.mcp-manager .mcp-debug-status{font-weight:600;color:var(--mcp-link)}.mcp-manager .mcp-debug-status[data-phase=received]{color:var(--hep-success,#168151)}.mcp-manager .mcp-debug-status:is([data-phase=failed],[data-phase=tool-error]){color:var(--hep-danger,#c43a40)}.mcp-manager .mcp-debug-status[data-phase=unknown]{color:var(--hep-warning,#8c610c)}
      .mcp-manager .mcp-parameter-editor{margin-top:16px}.mcp-manager .mcp-parameter-modes{display:flex;gap:8px;flex-wrap:wrap}.mcp-manager .mcp-parameter-modes>button[aria-pressed=true]{background:var(--mcp-active);border-color:var(--mcp-blue);color:var(--mcp-link)}.mcp-manager .mcp-parameter-fields{display:grid;gap:16px}.mcp-manager .mcp-parameter-field{min-width:0;display:grid;gap:8px}.mcp-manager .mcp-parameter-label{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;overflow-wrap:anywhere}.mcp-manager .mcp-parameter-label strong{font-weight:500}.mcp-manager .mcp-parameter-label [aria-label=必填]{color:var(--hep-danger,#c43a40)}.mcp-manager .mcp-parameter-meta{color:var(--mcp-muted);font-size:12px}.mcp-manager .mcp-parameter-description{margin:0;color:var(--mcp-muted);line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere}
      .mcp-manager .mcp-parameter-field>:is(input,select){width:100%;min-width:0;min-height:40px;border:1px solid var(--mcp-line);border-radius:8px;background:var(--hep-control-bg,var(--mcp-surface));color:var(--mcp-ink);padding:8px 10px}.mcp-manager .mcp-parameter-hint{display:block;margin:8px 0;color:var(--mcp-muted);font-size:12px;line-height:1.6;overflow-wrap:anywhere}.mcp-manager .mcp-parameter-field>.mcp-parameter-hint{margin:0}.mcp-manager .mcp-parameter-error{margin:4px 0;color:var(--hep-danger,#c43a40);overflow-wrap:anywhere}.mcp-manager .mcp-parameter-object{border-left:2px solid var(--mcp-line);padding-left:12px;min-width:0}.mcp-manager .mcp-parameter-object>summary{cursor:pointer;color:var(--mcp-link);padding:4px 0 8px}.mcp-manager .mcp-parameter-array{display:grid;gap:12px}.mcp-manager .mcp-parameter-item{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:8px;border-left:2px solid var(--mcp-line);padding-left:12px}.mcp-manager .mcp-parameter-actions{margin-top:16px}.mcp-manager .mcp-parameter-actions>button,.mcp-manager .mcp-parameter-unset{border-color:transparent;background:transparent;color:var(--mcp-link);justify-self:start;padding:4px 0}.mcp-manager .mcp-parameter-raw{margin-top:8px}
      .mcp-manager .mcp-debug-legacy{margin-top:16px}.mcp-manager .mcp-debug-legacy>summary{cursor:pointer;color:var(--mcp-muted);font-size:14px}
      @media(max-width:1100px){.mcp-manager .mcp-debug-layout{grid-template-columns:minmax(0,1fr)}}
      @media(max-width:760px){.mcp-manager .mcp-layout{grid-template-columns:minmax(0,1fr)}.mcp-manager .mcp-debug-target{align-items:stretch}.mcp-manager .mcp-debug-target>.hep-search-select{flex-basis:100%;width:100%}.mcp-manager .mcp-debug-result{min-height:200px}.mcp-manager .mcp-debug-target>button{margin-left:auto}.mcp-manager .mcp-parameter-item{grid-template-columns:minmax(0,1fr)}}
      .mcp-manager .mcp-template-dialog{background:var(--hep-surface,#fff);color:var(--hep-text,#172033);border:1px solid var(--hep-border,#d9dfe9);border-radius:12px;width:min(760px,calc(100% - 32px));max-height:calc(100dvh - 32px);padding:20px;box-sizing:border-box;overflow:auto}
      .mcp-template-dialog::backdrop{background:#14213866}
      .mcp-template-dialog h2,.mcp-template-dialog h3{margin:0}
      .mcp-template-dialog .mcp-card-head{align-items:flex-start}
      .mcp-template-dialog article{border-top:1px solid var(--hep-border,#d9dfe9);padding:14px 0;display:grid;gap:8px}
      .mcp-template-dialog article p,.mcp-template-dialog dl{margin:0}
      .mcp-template-dialog dl>div{display:grid;grid-template-columns:72px minmax(0,1fr);gap:8px}
      .mcp-template-dialog dd{margin:0;overflow-wrap:anywhere}
      @media(pointer:coarse){.mcp-manager .mcp-parameter-field>:is(input,select){min-height:44px}}
      @media(prefers-reduced-motion:reduce){.mcp-manager button,.mcp-manager input,.mcp-manager select,.mcp-manager summary::before{transition:none}.mcp-manager button:active:not(:disabled){transform:none}}
    `

    function Manager({ view, form, write, publishedService, isVisibleMcpId = allMcpIds, selectedServerId, selectedGroupId, onSelectServerId, onSelectGroupId, onOpenView, onValidationError, toolbarTarget, connectionTestTarget, active = true, renderToolbar, PasswordInput, SearchSelect }) {
      const state = form?.state
      const input = (value, change, props: import('react').InputHTMLAttributes<HTMLInputElement> = {}) => props.type === 'password' && !props.readOnly && PasswordInput
        ? <PasswordInput value={value ?? ''} onChange={event => change(event.target.value)} {...props} />
        : <input value={value ?? ''} onChange={event => change(event.target.value)} {...props} />
      const [draft, setDraft] = useState(null)
      const draftBase = React.useRef('')
      const [discovered, setDiscovered] = useState({})
      const [discoveredResources, setDiscoveredResources] = useState({})
      const [selected, setSelected] = useState('')
      const [sources, setSources] = useState(null)
      const [sourceId, setSourceId] = useState('')
      const [legacyToolName, setLegacyToolName] = useState('')
      const [legacyArguments, setLegacyArguments] = useState('{}')
      const [legacyResult, setLegacyResult] = useState(null)
      const [specName, setSpecName] = useState('')
      const [specUrl, setSpecUrl] = useState('')
      const [toolName, setToolName] = useState('')
      const [argumentsText, setArgumentsText] = useState('{}')
      const [uriText, setUriText] = useState('')
      const [result, setResult] = useState(null)
      const [catalog, setCatalog] = useState(null)
      const [status, setStatus] = useState('')
      const [copyNotice, setCopyNotice] = useState(null)
      const [checks, setChecks] = useState({})
      const [batch, setBatch] = useState(null)
      const batchRequest = React.useRef(null)
      const [recoveryDraft, setRecoveryDraft] = useState(null)
      const [copiedDraft, setCopiedDraft] = useState('')
      const [busy, setBusy] = useState(false)
      const [acceptingContract, setAcceptingContract] = useState(false)
      const [localPage, setLocalPage] = useState('servers')
      const [activeServer, setActiveServer] = useState(0)
      const [serverQuery, setServerQuery] = useState('')
      const [selectionQueries, setSelectionQueries] = useState(new Map())
      const [scopeQueries, setScopeQueries] = useState({})
      const [servicePane, setServicePane] = useState('connection')
      const [activeGroup, setActiveGroup] = useState(0)
      const [templateReview, setTemplateReview] = useState(null)
      const templateRequest = React.useRef(null)
      const templateDialog = React.useRef(null)
      const pendingTemplates = React.useRef([])
      const [tokenVisible, setTokenVisible] = useState(false)
      const [templateUri, setTemplateUri] = useState('')
      const [templateArguments, setTemplateArguments] = useState('{}')
      const [debugType, setDebugType] = useState('tools')
      const [resultBasis, setResultBasis] = useState(null)
      const [parametersValid, setParametersValid] = useState(true)
      const [parameterDrafts, setParameterDrafts] = useState(new Map())
      const diagnosticDrafts = React.useRef(new Map())
      const diagnosticReceipts = React.useRef(new Map())
      const capabilityRequests = React.useRef(new Map())
      const diagnosticGeneration = React.useRef(0)
      const diagnosticView = React.useRef('')
      const previousDiagnostic = React.useRef('')
      const diagnosticInputs = React.useRef(null)
      const toolDrafts = React.useRef(new Map())
      const templateDrafts = React.useRef(new Map())
      const selectionKey = selected || state?.value?.servers?.find(server => isVisibleMcpId(server.id))?.id || ''
      if (!previousDiagnostic.current || previousDiagnostic.current === selectionKey) diagnosticInputs.current = { toolName, argumentsText, uriText, templateUri, templateArguments, debugType, result, resultBasis }
      useEffect(() => {
        if (previousDiagnostic.current === selectionKey) return
        if (previousDiagnostic.current) diagnosticDrafts.current.set(previousDiagnostic.current, diagnosticInputs.current)
        const saved = diagnosticDrafts.current.get(selectionKey)
        previousDiagnostic.current = selectionKey
        const nextName = initialTool.current || saved?.toolName || ''
        setToolName(nextName); initialTool.current = ''
        setArgumentsText(toolDrafts.current.get(`${selectionKey}:${nextName}`) ?? (nextName === saved?.toolName ? saved.argumentsText : undefined) ?? '{}'); setUriText(saved?.uriText ?? '')
        setTemplateUri(saved?.templateUri || ''); setTemplateArguments(saved?.templateArguments ?? '{}')
        const kind = saved?.debugType || 'tools'
        const name = kind === 'tools' ? nextName : kind === 'templates' ? saved?.templateUri : saved?.uriText
        const receipt = diagnosticReceipts.current.get(`${selectionKey}:${kind}:${name}`)
        setDebugType(kind); setResult(receipt?.result ?? saved?.result ?? null); setResultBasis(receipt?.basis ?? saved?.resultBasis ?? null)
      }, [selectionKey])
      const diagnosticRequest = React.useRef(0)
      const diagnosticTarget = React.useRef('')
      const initialTool = React.useRef('')
      useEffect(() => { setBusy(capabilityRequests.current.has(diagnosticView.current)); if (page === 'connection') setStatus('') }, [debugType, toolName, uriText, templateUri])
      const page = ['servers', 'groups', 'connection'].includes(view) ? view : localPage
      const templateReviewScope = JSON.stringify([active, view, page, draft?.groups[activeGroup]?.id, selectedGroupId, state?.revision])
      useEffect(() => {
        return () => { templateRequest.current?.abort(); templateRequest.current = null }
      }, [templateReviewScope])
      const visibleTemplateReview = templateReview?.scope === templateReviewScope && isVisibleMcpId(templateReview.groupId) ? templateReview : null
      useEffect(() => {
        const dialog = templateDialog.current
        if (visibleTemplateReview && dialog && !dialog.open) dialog.showModal()
      }, [Boolean(visibleTemplateReview)])
      const setPage = next => { setLocalPage(next); if (next === 'servers') onValidationError?.() }
      const openGroupDiagnostic = groupId => { setSelected(`group:${groupId}`); if (onOpenView) onOpenView('connection', undefined, groupId); else setPage('connection') }
      const openDiagnostic = (serverId, name?: string) => { if (name) { initialTool.current = serverId === selectionKey ? '' : name; setToolName(name); setArgumentsText(toolDrafts.current.get(`${serverId}:${name}`) ?? initialArguments(discovered[serverId]?.find(tool => tool.name === name)?.inputSchema)); setDebugType('tools'); setResult(null); setResultBasis(null) }; setSelected(serverId); if (onOpenView) onOpenView('connection', serverId); else setPage('connection') }
      const copy = async (key, value, onCopied = () => {}) => {
        try {
          await copyText(value)
          onCopied()
          setCopyNotice({ key, value, message: '已复制。' })
        } catch {
          setCopyNotice({ key, value, message: '无法自动复制，请选中下方内容手动复制。', manual: true })
        }
      }
      const copyFeedback = (key, value) => copyNotice?.key === key && copyNotice.value === value && <div className="mcp-copy-feedback" role="status">
        {copyNotice.message}{copyNotice.manual && <textarea aria-label="手动复制内容" readOnly rows={3} value={value} onFocus={event => event.currentTarget.select()} />}
      </div>
      useEffect(() => {
        if (state?.status !== 'ready') return
        const latest = { servers: structuredClone(state.value.servers ?? []),
          groups: structuredClone(state.value.groups ?? []), sharedToken: state.value.sharedToken ?? '', revision: state.revision }
        const contents = value => JSON.stringify({ servers: value.servers, groups: value.groups, sharedToken: value.sharedToken })
        setDraft(previous => {
          const incoming = contents(latest)
          const current = previous && contents(previous)
          if (previous && current !== draftBase.current && current !== incoming) return previous
          draftBase.current = incoming
          return latest
        })
      }, [state?.value, state?.revision, state?.status])
      useEffect(() => {
        setBatch(null)
        return () => cancelConnectionTests()
      }, [state?.revision])
      useEffect(() => {
        return () => cancelConnectionTests()
      }, [active, !!connectionTestTarget])

      function cancelConnectionTests() {
        batchRequest.current?.abort()
        batchRequest.current = null
        setBatch(previous => previous?.running ? { ...previous, running: false, cancelled: true } : previous)
        setChecks(previous => Object.fromEntries(Object.entries<{ pending?: boolean }>(previous).filter(([, check]) => !check.pending)))
      }
      async function readService(serverId, signal?: AbortSignal) {
        const response = await fetch(new URL('api/mcp-manager', document.baseURI), { method: 'POST', credentials: 'same-origin', signal,
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ serverId, action: 'test' }) })
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
        return data
      }
      async function readTemplates(serverId, signal?: AbortSignal) {
        const data = await readService(serverId, signal)
        const templates = data.resourceTemplates
        if (templates?.unavailable || !Array.isArray(templates?.resourceTemplates)) {
          throw new Error(templates?.error || '服务未返回资源模板目录。')
        }
        return { data, catalog: templates.resourceTemplates }
      }
      function recordDiscovery(server, data) {
        setDiscovered(previous => ({ ...previous, [server.id]: data.toolsUnavailable ? undefined : data.tools ?? [] }))
        setDiscoveredResources(previous => ({ ...previous, [server.id]: {
          resourceUris: data.resources?.unavailable ? undefined : data.resources?.resources,
          resourceTemplates: data.resourceTemplates?.unavailable ? undefined : data.resourceTemplates?.resourceTemplates,
        } }))
        const unavailable = [data.toolsUnavailable && '工具', data.resources?.unavailable && '资源', data.resourceTemplates?.unavailable && '模板'].filter(Boolean)
        const empty = data.openapiDiscovery?.availableOperations === 0
        const partial = unavailable.length > 0 || empty || data.openapiDiscovery?.skippedOperations?.length > 0
        setChecks(previous => ({ ...previous, [server.id]: { at: new Date().toLocaleString(), revision: state.revision,
          tools: data.toolsUnavailable ? undefined : data.tools?.length ?? 0,
          resources: data.resources?.unavailable ? undefined : data.resources?.resources?.length,
          templates: data.resourceTemplates?.unavailable ? undefined : data.resourceTemplates?.resourceTemplates?.length,
          openapiDiscovery: data.openapiDiscovery, empty, partial, reason: unavailable.length ? [data.toolsError, data.resources?.error, data.resourceTemplates?.error].filter(Boolean).join('；') || `${unavailable.join('、')}目录读取失败，可重试连接测试。` : '',
          kind: server.platformComposition ? 'platform' : server.specUrl ? 'openapi' : 'mcp' } }))
        return partial
      }
      async function testConnections() {
        if (batchRequest.current || busy || !active || state?.status !== 'ready') return
        const servers = savedServers.filter(server => isVisibleMcpId(server.id))
        const enabled = servers.filter(server => server.enabled !== false)
        const run = new AbortController()
        batchRequest.current = run
        const current = () => batchRequest.current === run && !run.signal.aborted
        setBatch({ running: true, total: enabled.length, completed: 0, succeeded: 0, failed: 0, partial: 0, skipped: servers.length - enabled.length })
        setChecks(previous => ({ ...previous, ...Object.fromEntries(enabled.map(server => [server.id, { revision: state.revision, pending: true }])) }))
        let next = 0
        await Promise.all(Array.from({ length: Math.min(4, enabled.length) }, async () => {
          while (current() && next < enabled.length) {
            const server = enabled[next++]
            const request = new AbortController()
            const abort = () => request.abort()
            run.signal.addEventListener('abort', abort, { once: true })
            let timedOut = false
            const timeout = setTimeout(() => { timedOut = true; request.abort() }, 20_000)
            let outcome = 'failed'
            try {
              const data = await readService(server.id, request.signal)
              if (!current()) return
              outcome = recordDiscovery(server, data) ? 'partial' : 'succeeded'
            } catch (error) {
              if (!current()) return
              setChecks(previous => ({ ...previous, [server.id]: { at: new Date().toLocaleString(), revision: state.revision, failed: true,
                reason: timedOut ? '连接测试超过 20 秒，请检查服务后重试。' : `${error instanceof Error ? error.message : String(error)}` } }))
            } finally {
              clearTimeout(timeout)
              run.signal.removeEventListener('abort', abort)
            }
            if (current()) setBatch(previous => ({ ...previous, completed: previous.completed + 1, [outcome]: previous[outcome] + 1 }))
          }
        }))
        if (current()) { batchRequest.current = null; setBatch(previous => ({ ...previous, running: false })) }
      }
      useEffect(() => {
        if (!draft || state?.status !== 'ready') return
        const dirty = JSON.stringify({ servers: draft.servers, groups: draft.groups, sharedToken: draft.sharedToken })
          !== JSON.stringify({ servers: state.value.servers ?? [], groups: state.value.groups ?? [], sharedToken: state.value.sharedToken ?? '' })
        if (!dirty && !recoveryDraft) return
        const protect = event => { event.preventDefault(); event.returnValue = '' }
        window.addEventListener('beforeunload', protect)
        return () => window.removeEventListener('beforeunload', protect)
      }, [draft, state?.value, state?.status, recoveryDraft])
      useEffect(() => {
        setServicePane('connection')
      }, [selectedServerId])
      useEffect(() => {
        if (!selectedServerId || !draft) return
        setSelected(selectedServerId)
        const servers = [...draft.servers, ...(publishedService ? [publishedService] : [])]
        const index = servers.findIndex(server => server.id === selectedServerId)
        if (index >= 0) setActiveServer(current => current === index ? current : index)
      }, [selectedServerId, draft?.servers, publishedService?.id])
      useEffect(() => {
        if (!selectedGroupId) return
        setSelected(`group:${selectedGroupId}`)
        const index = draft?.groups.findIndex(group => group.id === selectedGroupId)
        if (index >= 0) setActiveGroup(index)
      }, [selectedGroupId, draft?.groups])
      useEffect(() => {
        for (const [key, receipt] of diagnosticReceipts.current) {
          if (receipt.basis.phase === 'running') diagnosticReceipts.current.set(key, { result: null, basis: { ...receipt.basis, phase: 'unknown', message: '调试对象或配置已切换，未继续接收原请求的回执。远端可能已执行，请先核对结果。' } })
        }
        diagnosticRequest.current++; diagnosticGeneration.current++; capabilityRequests.current.clear()
        if (resultBasis && !resultBasis.targetKey.endsWith(`:${state?.revision}`)) { setResult(null); setResultBasis(null) }
        setBusy(false); setSources(null); setCatalog(null); setLegacyResult(null); if (page === 'connection') setStatus('')
      }, [selectionKey, state?.revision])
      if (view === 'summary') return <>通过 OpenAPI 规范生成 MCP tools/resources，并管理分组链接。</>
      if (!draft || !state) return <div className="mcp-manager" role="status" aria-label="读取 MCP 配置" aria-busy="true"><style>{styles}</style><span className="mcp-loading-indicator" aria-hidden="true" /></div>

      const visibleServers = [...draft.servers, ...(publishedService ? [publishedService] : [])]
      const shownServers = visibleServers.map((server, index) => ({ server, index })).filter(({ server }) => isVisibleMcpId(server.id))
      const shownGroups = draft.groups.map((group, index) => ({ group, index })).filter(({ group }) => isVisibleMcpId(group.id))
      const publishedToolsOf = server => (server.publishedTools ?? []).filter(tool => isVisibleMcpId(tool.toolName || tool.name))
      const filteredServers = shownServers.filter(({ server }) =>
        `${server.serverName ?? ''} ${server.id ?? ''} ${server.description ?? ''}`.toLowerCase().includes(serverQuery.trim().toLowerCase()))
      const addServer = () => { setActiveServer(draft.servers.length); setServicePane('connection'); onSelectServerId?.(); setDraft(previous => ({ ...previous, servers: [...previous.servers, emptyServer()] })) }
      const clearCheck = id => { if (id) setChecks(previous => { const next = { ...previous }; delete next[id]; return next }) }
      const serverDraftChanged = server => !server.platformComposition && JSON.stringify(server) !== JSON.stringify((state.value.servers ?? []).find(item => item.id === server.id))
      const templateConnectionChanged = serverId => {
        const connection = server => server && { ...server, tools: undefined }
        return JSON.stringify(connection(draft.servers.find(server => server.id === serverId)))
          !== JSON.stringify(connection((state.value.servers ?? []).find(server => server.id === serverId)))
      }
      const checkOf = server => server && !serverDraftChanged(server) && checks[server.id]?.revision === state.revision ? checks[server.id] : null
      const editServer = (index, field, value) => {
        if (field !== 'tools') clearCheck(draft.servers[index]?.id)
        if (field === 'id' && selectedServerId === draft.servers[index]?.id) {
          setActiveServer(index)
          onSelectServerId?.(value)
        }
        setDraft(previous => {
          const next = structuredClone(previous)
          const server = next.servers[index]
          server[field] = value
          if (field === 'authType' && value === 'login') {
            delete server.apiKey
            delete server.authHeader
          }
          if (field === 'authType' && value === 'credential') {
            delete server.loginUrl
            delete server.loginUsername
            delete server.loginPassword
            delete server.loginTokenPath
          }
          return next
        })
      }
      const switchServerType = (index, type) => {
        clearCheck(draft.servers[index]?.id)
        setDraft(previous => {
        const next = structuredClone(previous)
        const current = next.servers[index]
        const saved = (state.value.servers ?? []).find(server => server.id === current.id)
        const restore = saved && (type === 'openapi' ? 'specUrl' in saved : !('specUrl' in saved))
        const source = restore ? structuredClone(saved) : type === 'openapi' ? emptyServer()
          : { url: '', headers: [], tools: { mode: 'all', names: [] } }
        next.servers[index] = { ...source, id: current.id, description: current.description ?? '',
          serverName: current.serverName, enabled: current.enabled }
        return next
        })
      }
      const editGroup = (index, update) => setDraft(previous => {
        const next = structuredClone(previous)
        update(next.groups[index])
        return next
      })
      const reconcileGroupSelections = (serverId, data) => {
        const categories = [
          { field: 'names', label: '工具', values: data.toolsUnavailable || !Array.isArray(data.tools) ? undefined : new Set<string>(data.tools.map(tool => tool.name).filter(Boolean)) },
          { field: 'resourceUris', label: '资源', values: data.resources?.unavailable || !Array.isArray(data.resources?.resources) ? undefined : new Set<string>(data.resources.resources.map(resource => resource.uri).filter(Boolean)) },
          { field: 'resourceTemplates', label: '资源模板', values: data.resourceTemplates?.unavailable || !Array.isArray(data.resourceTemplates?.resourceTemplates) ? undefined : new Set<string>(data.resourceTemplates.resourceTemplates.map(template => template.uriTemplate).filter(Boolean)) },
        ]
        const removed = categories.map(category => ({ ...category, values: [] }))
        const migrated = categories.map(category => ({ ...category, values: [] }))
        const openapi = (state.value.servers ?? []).find(server => server.id === serverId)?.specUrl
        const next = structuredClone(draft)
        for (const group of next.groups) {
          if (!isVisibleMcpId(group.id)) continue
          for (const member of group.members ?? []) {
            if (member.serverId !== serverId) continue
            for (const [index, category] of categories.entries()) {
              if (!category.values) continue
              const current = member[category.field] ?? []
              member[category.field] = [...new Set(current.flatMap(value => {
                const matched = category.values.has(value) ? value : openapi && category.field !== 'names'
                  ? matchResourceAddress(value, category.values) : undefined
                if (matched) {
                  if (matched !== value && !migrated[index].values.includes(matched)) migrated[index].values.push(matched)
                  return [matched]
                }
                if (openapi && category.field === 'resourceTemplates' && /^\/(?!\/)/.test(resourceAddressIdentity(value))) return [value]
                if (!removed[index].values.includes(value)) removed[index].values.push(value)
                return []
              }))]
            }
          }
          group.members = (group.members ?? []).filter(member => member.names?.length || member.resourceUris?.length || member.resourceTemplates?.length)
        }
        return { draft: next, removed: removed.filter(category => category.values.length), migrated: migrated.filter(category => category.values.length), unavailable: categories.filter(category => !category.values) }
      }
      const savedServers = [...(state.value.servers ?? []), ...(publishedService ? [publishedService] : [])]
      const diagnosticServers = savedServers.filter(server => isVisibleMcpId(server.id))
      const diagnosticGroups = (state.value.groups ?? []).filter(group => isVisibleMcpId(group.id))
      const isGroup = selected.startsWith('group:')
      const diagnosticGroup = isGroup ? diagnosticGroups.find(group => group.id === selected.slice(6)) : null
      const diagnosticServer = isGroup ? null : selected ? diagnosticServers.find(server => server.id === selected) : diagnosticServers[0]
      const hiddenDiagnostic = !isVisibleMcpId(isGroup ? selected.slice(6) : selected)
      const diagnosticId = (isGroup ? diagnosticGroup : diagnosticServer)?.id ?? ''
      const targetKey = `${isGroup ? 'group' : 'server'}:${diagnosticId}:${state.revision}`
      const diagnosticSignature = JSON.stringify(debugType === 'tools' ? { type: debugType, toolName, argumentsText } : debugType === 'templates' ? { type: debugType, templateUri, templateArguments } : { type: debugType, uriText })
      const currentCatalog = catalog?.targetKey === targetKey ? catalog.data : null
      const diagnosticTools = (currentCatalog?.tools ?? []).filter(tool => isVisibleMcpId(tool.name))
      const currentTool = diagnosticTools.find(tool => tool.name === toolName)
      const showResult = resultBasis && !hiddenDiagnostic && isVisibleMcpId(resultBasis.capability)
      const currentResource = currentCatalog?.resources?.resources?.find(item => item.uri === uriText)
      const currentTemplate = currentCatalog?.resourceTemplates?.resourceTemplates?.find(item => item.uriTemplate === templateUri)
      const parameterKey = `${selectionKey}:${debugType}:${debugType === 'tools' ? toolName : templateUri}`
      const parameterSchema = debugType === 'tools' ? currentTool?.inputSchema : templateParameterSchema(templateUri)
      const updateParameterDraft = value => setParameterDrafts(previous => new Map(previous).set(parameterKey, value))
      const updateArguments = value => { toolDrafts.current.set(`${selectionKey}:${toolName}`, value); setArgumentsText(value) }
      const updateTemplateArguments = value => { templateDrafts.current.set(`${selectionKey}:${templateUri}`, value); setTemplateArguments(value) }
      diagnosticTarget.current = targetKey
      diagnosticView.current = `${selectionKey}:${debugType}:${debugType === 'tools' ? toolName : debugType === 'templates' ? templateUri : uriText}`
      const call = async (action, extra: Record<string, unknown> = {}) => {
        const requestId = ++diagnosticRequest.current
        const generation = diagnosticGeneration.current
        const execution = action === 'callTool' || action === 'readResource'
        const capability = action === 'readResource' ? extra.uri || extra.uriTemplate : toolName
        const receiptKey = `${selectionKey}:${debugType}:${capability}`
        if (execution) capabilityRequests.current.set(receiptKey, requestId)
        const current = () => diagnosticTarget.current === targetKey && diagnosticGeneration.current === generation
          && (execution ? capabilityRequests.current.get(receiptKey) === requestId : diagnosticRequest.current === requestId)
        const visible = () => !execution || diagnosticView.current === receiptKey
        const basis = { targetKey, signature: diagnosticSignature, object: `${isGroup ? '分组' : '服务'} ${diagnosticId}`, capability, at: new Date().toLocaleString() }
        const receipt = (phase, data = null, message = '') => {
          const nextBasis = { ...basis, phase, message }
          diagnosticReceipts.current.set(receiptKey, { result: data, basis: nextBasis })
          if (visible()) { setResult(data); setResultBasis(nextBasis) }
        }
        setBusy(true)
        setStatus('')
        if (execution) receipt('running')
        let rejected = false
        try {
          const response = await fetch(new URL('api/mcp-manager', document.baseURI), {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...(isGroup ? { groupId: diagnosticId } : { serverId: diagnosticId }), action, ...extra }),
          })
          rejected = !response.ok
          const data = await response.json()
          if (!current()) return
          if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
          if (['sources', 'create', 'refresh', 'toggle', 'components', 'logs', 'preview', 'invoke'].includes(action)) setLegacyResult(data)
          else if (execution) receipt(data?.isError ? 'tool-error' : 'received', data)
          if (action === 'sources' || action === 'create' || action === 'refresh' || action === 'toggle') {
            const list = action === 'sources' ? data : await callSources(diagnosticId)
            if (!current()) return
            setSources(list)
          }
          if (action === 'test') {
            const latest = diagnosticInputs.current
            const latestName = latest?.toolName ?? toolName
            const latestArguments = latest?.argumentsText ?? argumentsText
            const nextTool = data.tools?.find(tool => tool.name === latestName) ?? data.tools?.[0]
            if (nextTool) {
              const saved = toolDrafts.current.get(`${selectionKey}:${nextTool.name}`)
              if (nextTool.name !== latestName) {
                if (latestName) toolDrafts.current.set(`${selectionKey}:${latestName}`, latestArguments)
                setToolName(nextTool.name); setArgumentsText(saved ?? initialArguments(nextTool.inputSchema)); restoreDiagnosticReceipt('tools', nextTool.name)
              } else if (saved === undefined && latestArguments === '{}') setArgumentsText(initialArguments(nextTool.inputSchema))
            }
            setCatalog({ targetKey, ...(isGroup ? { groupId: diagnosticId } : { serverId: diagnosticId }), data })
            if (!isGroup) {
              recordDiscovery(savedServers.find(server => server.id === diagnosticId) ?? { id: diagnosticId }, data)
            }
          }
          if (visible()) setStatus(action === 'test' ? (data.openapiDiscovery ? '' : data.toolsUnavailable || data.resources?.unavailable || data.resourceTemplates?.unavailable ? '部分列表读取失败，已保留可用的发现结果；可重试发现。' : isGroup ? '已连接已发布分组端点并读取能力列表；业务效果请以实际调用结果为准。' : '配置解析与工具发现成功；新会话仍需单独验证。')
            : execution ? '' : '上游操作已返回；请检查下方结果和新会话。')
        } catch (error) { if (!current()) return; if (action === 'test' && !isGroup) setChecks(previous => ({ ...previous, [diagnosticId]: { at: new Date().toLocaleString(), revision: state.revision, failed: true } })); if (execution) receipt(rejected ? 'failed' : 'unknown', null, String(error)); else if (visible()) setStatus(String(error)) }
        finally { if (current()) { if (execution) capabilityRequests.current.delete(receiptKey); if (visible()) setBusy(false) } }
      }
      const callSources = async serverId => {
        const response = await fetch(new URL('api/mcp-manager', document.baseURI), { method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ serverId, action: 'sources' }) })
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
        return data
      }
      const callTool = action => {
        if (action === 'callTool') {
          const errors = parameterErrors(currentTool?.inputSchema, argumentsText)
          if (!parametersValid || errors.length) { setStatus(errors[0] || '请先修正参数中的格式错误。'); return }
        }
        try { return call(action, { sourceId, toolName: action === 'callTool' ? toolName : legacyToolName, arguments: JSON.parse(action === 'callTool' ? argumentsText : legacyArguments) }) }
        catch (error) { setStatus(`工具参数 JSON 无效：${String(error)}`) }
      }
      const restoreDiagnosticReceipt = (kind, name) => { const saved = diagnosticReceipts.current.get(`${selectionKey}:${kind}:${name}`); setResult(saved?.result ?? null); setResultBasis(saved?.basis ?? null) }
      const selectDebugTool = name => { toolDrafts.current.set(`${selectionKey}:${toolName}`, argumentsText); setToolName(name); setArgumentsText(toolDrafts.current.get(`${selectionKey}:${name}`) ?? initialArguments(currentCatalog?.tools?.find(tool => tool.name === name)?.inputSchema)); restoreDiagnosticReceipt('tools', name) }
      const selectDebugTemplate = uri => { templateDrafts.current.set(`${selectionKey}:${templateUri}`, templateArguments); setTemplateUri(uri); setTemplateArguments(templateDrafts.current.get(`${selectionKey}:${uri}`) ?? initialArguments(templateParameterSchema(uri))); restoreDiagnosticReceipt('templates', uri) }
      const selectDebugType = kind => { setDebugType(kind); restoreDiagnosticReceipt(kind, kind === 'tools' ? toolName : kind === 'templates' ? templateUri : uriText) }
      const objectSelect = props => SearchSelect ? <SearchSelect key={`${targetKey}:${props.label}`} {...props}/> : <label className="mcp-field">{props.label}<select aria-label={props.label} value={props.value} onChange={event => props.onChange(event.target.value)}><option value="">{props.placeholder || '请选择'}</option>{props.options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{[option.label, option.detail].filter(Boolean).join(' · ')}</option>)}</select></label>
      const description = (value, identity) => !value ? null : value.length > 180 || value.split('\n').length > 3
        ? <details key={identity} className="mcp-debug-description"><summary><span>{value}</span><small>展开完整说明</small></summary><p>{value}</p></details>
        : <p className="mcp-debug-description-text">{value}</p>
      const resultContent = value => {
        const items = value?.content ?? value?.contents
        return Array.isArray(items) ? <>{items.map((item, index) => <div key={index}>{item.uri && <p className="mcp-muted">{item.uri}</p>}{typeof item.text === 'string' ? <pre className="mcp-result">{item.text}</pre> : <p className="mcp-muted">{item.type || item.mimeType || '非文本内容'} · 完整内容见原始响应</p>}</div>)}{value.structuredContent !== undefined && <pre className="mcp-result">{JSON.stringify(value.structuredContent, null, 2)}</pre>}</>
          : <pre className="mcp-result">{JSON.stringify(value, null, 2)}</pre>
      }
      const downloadResult = () => { const url = URL.createObjectURL(new Blob([JSON.stringify({ ...resultBasis, result }, null, 2)], { type: 'application/json' })); const link = document.createElement('a'); link.href = url; link.download = 'mcp-debug-result.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 0) }
      const save = async (value = draft) => {
        setBusy(true)
        setStatus('')
        try {
          for (const [index, server] of value.servers.entries()) {
            const invalid = message => { setActiveServer(index); onSelectServerId?.(server.id); setServicePane('connection'); setPage('servers'); throw new Error(`第 ${index + 1} 项服务：${message}`) }
            if (!/^[A-Za-z0-9_-]{1,32}$/.test(server.id)) invalid('ID 须为 1–32 个字母、数字、下划线或连字符')
            if (!('specUrl' in server)) {
              if (server.enabled !== false && !server.url) invalid('请填写 MCP URL')
              continue
            }
            if (server.enabled !== false && !server.specUrl) invalid('请填写 OpenAPI 接口规范地址')
            if (!server.specUrl) continue
            const url = new URL(server.specUrl)
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('OpenAPI 接口规范地址须为 HTTP(S) URL')
            if (server.authType === 'credential' && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(server.authHeader ?? 'Authorization')) throw new Error('凭据 Header 字段名无效')
            if (server.authType === 'login') {
              if (!server.loginUrl) continue
              const loginUrl = new URL(server.loginUrl)
              if (!['http:', 'https:'].includes(loginUrl.protocol) || loginUrl.username || loginUrl.password || loginUrl.hash) throw new Error('登录接口地址须为 HTTP(S) URL')
              if (server.loginTokenPath && !server.loginTokenPath.split('.').every(part => /^[A-Za-z_][\w-]*$/.test(part))) throw new Error('凭据字段路径无效')
            }
          }
          const draftAdoptions = pendingTemplates.current.filter(update => {
            if (update.revision !== value.revision) return false
            const member = value.groups.find(group => group.id === update.groupId)?.members.find(item => item.serverId === update.serverId)
            return member?.resourceTemplates?.includes(update.current) && !member.resourceTemplates.includes(update.saved)
          })
          for (const update of draftAdoptions) {
            if (templateConnectionChanged(update.serverId)) {
              throw new Error(`服务 ${update.serverId} 的连接已有更改，请撤销模板采用后先保存连接，再重新检测。`)
            }
          }
          for (const serverId of new Set(draftAdoptions.map(update => update.serverId))) {
            const { catalog } = await readTemplates(serverId)
            for (const update of draftAdoptions.filter(item => item.serverId === serverId)) {
              const observed = inspectOpenApiTemplate(update.saved, catalog)
              if (!('item' in observed) || observed.item.uriTemplate !== update.current
                || templateSchemaSignature(observed.item.inputSchema) !== update.schema) {
                throw new Error(`服务 ${update.serverId} 的目录已经变化，请重新检测接口更新并核对草稿。`)
              }
            }
          }
          const response = await write([
            { op: 'set', path: ['servers'], value: value.servers },
            { op: 'set', path: ['groups'], value: value.groups },
            { op: 'set', path: ['sharedToken'], value: value.sharedToken },
          ], value.revision)
          setStatus(response.ok ? '配置已保存。请新建会话验证连接与工具发现。'
            : `保存失败：${response.error.message}`)
          if (response.ok && response.value?.value && response.value.revision) {
            const saved = { ...structuredClone(response.value.value), revision: response.value.revision }
            draftBase.current = JSON.stringify({ servers: saved.servers, groups: saved.groups, sharedToken: saved.sharedToken })
            setDraft(saved)
          }
          if (response.ok) setCatalog(null)
          if (response.ok) pendingTemplates.current = []
          if (response.ok) cancelConnectionTests()
        } catch (error) { setStatus(String(error)) }
        finally { setBusy(false) }
      }
      const deleteGroup = async (group, index, savedGroup) => {
        if (!window.confirm(savedGroup ? `删除分组「${group.id}」？现有 MCP 链接将失效。` : `删除未保存的分组「${group.id}」？`)) return
        const remaining = previous => previous.groups.filter((_, at) => at !== index)
        if (!savedGroup) {
          setDraft(previous => ({ ...previous, groups: remaining(previous) }))
          setActiveGroup(Math.max(0, index - 1))
          return
        }
        setBusy(true)
        setStatus('')
        try {
          const response = await write([{ op: 'deleteGroup', path: ['groups', group.id] }], draft.revision)
          if (!response.ok) throw new Error(response.error.message)
          const saved = response.value
          draftBase.current = JSON.stringify({ servers: saved.value.servers, groups: saved.value.groups, sharedToken: saved.value.sharedToken })
          setDraft(previous => ({ ...previous, groups: remaining(previous), revision: saved.revision }))
          setActiveGroup(Math.max(0, index - 1))
          setCatalog(null)
          setStatus('分组已删除，原 MCP 链接已失效。')
        } catch (error) { setStatus(`删除失败：${error.message}`) }
        finally { setBusy(false) }
      }
      const toggleSelection = (groupIndex, serverId, field, value) => editGroup(groupIndex, group => {
        let member = group.members.find(item => item.serverId === serverId)
        if (!member) { member = { serverId, names: [], resourceUris: [], resourceTemplates: [] }; group.members.push(member) }
        const current = member[field] ?? []
        member[field] = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
        group.members = group.members.filter(item => item.names?.length || item.resourceUris?.length || item.resourceTemplates?.length)
      })
      const mergeDuplicateMembers = groupIndex => editGroup(groupIndex, group => {
        const firstByServer = new Map()
        group.members = group.members.filter(member => {
          const first = firstByServer.get(member.serverId)
          if (!first) { firstByServer.set(member.serverId, member); return true }
          for (const field of ['names', 'resourceUris', 'resourceTemplates']) {
            first[field] = [...new Set([...(first[field] ?? []), ...(member[field] ?? [])])]
          }
          return false
        })
      })
      const sourceList = Array.isArray(sources) ? sources : sources?.items ?? sources?.data ?? []
      const isDirty = JSON.stringify(draft.servers) !== JSON.stringify(state.value.servers ?? [])
        || JSON.stringify(draft.groups) !== JSON.stringify(state.value.groups ?? [])
        || draft.sharedToken !== (state.value.sharedToken ?? '')
      const incomingContent = JSON.stringify({ servers: state.value.servers ?? [], groups: state.value.groups ?? [], sharedToken: state.value.sharedToken ?? '' })
      const conflict = isDirty && (draft.revision !== state.revision || draftBase.current !== incomingContent)
      const draftContent = JSON.stringify(draft)
      const hiddenServer = !isVisibleMcpId(selectedServerId)
      const currentServerIndex = selectedServerId ? shownServers.find(({ server }) => server.id === selectedServerId)?.index ?? -1
        : shownServers.find(({ index }) => index === activeServer)?.index ?? shownServers[0]?.index ?? -1
      const editingServer = visibleServers[currentServerIndex]
      const currentCheck = checkOf(editingServer)
      const contractLabels = { ready: '合同探测通过', unreachable: '上游不可达', auth_failed: '授权失效',
        protocol_incompatible: '协议不兼容', spec_drift: '规范漂移', tool_error: '工具调用失败' }
      const contractStages = { transport: '连接上游', initialize: '初始化 MCP', catalog: '列举 MCP 目录', specification: '读取 OpenAPI 规范' }
      const contractOf = server => server && !serverDraftChanged(server) ? state.contractStatuses?.[server.id] : undefined
      const currentContract = contractOf(editingServer)
      const acceptCurrentContract = async () => {
        const id = editingServer.id
        const digest = currentContract.pendingDigest
        if (!window.confirm(`确认服务「${editingServer.serverName || id}」的新合同？请先核对以下工具变化。\n${currentContract.drift.join('、')}`)) return
        setAcceptingContract(true)
        try {
          const response = await form.acceptContract(id, digest)
          setStatus(response.ok ? '已确认新合同。已移除的工具仍需调整组合引用。' : response.error.message)
        } catch { setStatus('MCP 合同确认失败，请检查连接后重试。') }
        finally { setAcceptingContract(false) }
      }
      const currentTools = currentCheck && !currentCheck.pending && !currentCheck.failed ? discovered[editingServer?.id] ?? [] : []
      // 工具范围草稿不改变连接目录；连接资料变化后仍需保存并重新发现。
      const savedEditingServer = (state.value.servers ?? []).find(server => server.id === editingServer?.id)
      const scopeCheck = checks[editingServer?.id]
      const scopeCatalog = scopeCheck && !scopeCheck.failed && scopeCheck.revision === state.revision
        && JSON.stringify({ ...editingServer, tools: undefined }) === JSON.stringify({ ...savedEditingServer, tools: undefined })
        ? discovered[editingServer?.id] : undefined
      const scopeQuery = scopeQueries[editingServer?.id] ?? ''
      const scopeNames = editingServer?.tools?.names ?? []
      const scopeOptions = [...(scopeCatalog ?? []), ...scopeNames.filter(name => !(scopeCatalog ?? []).some(tool => tool.name === name))
        .map(name => ({ name, unavailable: true }))].filter(tool => `${tool.name} ${tool.description ?? ''}`.toLowerCase().includes(scopeQuery.trim().toLowerCase()))
      const hiddenGroup = !isVisibleMcpId(draft.groups[activeGroup]?.id) && draft.groups[activeGroup]?.id === selectedGroupId
      const currentGroupIndex = hiddenGroup ? -1 : shownGroups.find(({ index }) => index === activeGroup)?.index ?? shownGroups[0]?.index ?? -1
      const editingGroup = draft.groups[currentGroupIndex]
      const selectedNames = new Map()
      for (const member of editingGroup?.members ?? []) {
        const server = visibleServers.find(item => item.id === member.serverId && item.enabled !== false && isVisibleMcpId(item.id))
        if (!server) continue
        const catalogs = [
          ['names', 'name', server.platformComposition ? compositionTools(server) : discovered[server.id]],
          ['resourceUris', 'uri', discoveredResources[server.id]?.resourceUris],
          ['resourceTemplates', 'uriTemplate', discoveredResources[server.id]?.resourceTemplates],
        ]
        for (const [field, key, items] of catalogs) for (const value of member[field] ?? []) {
          if (field === 'names' && server.tools?.mode === 'selected' && !server.tools.names.includes(value)) continue
          const item = items?.find(item => item[key] === value)
          const name = item?.name || (field === 'names' ? value : undefined)
          if (!name) continue
          const identity = JSON.stringify(server.specUrl && item?.httpOperation
            ? [server.id, name, item.httpOperation.method, item.httpOperation.path] : [server.id, field, value])
          const entries = selectedNames.get(name) ?? new Map()
          entries.set(identity, `${server.id}/${field}/${value}`); selectedNames.set(name, entries)
        }
      }
      const nameConflicts = [...selectedNames].filter(([, entries]) => entries.size > 1)
      const duplicateIds = editingGroup ? duplicateMemberIds(editingGroup.members) : []
      const savedGroup = (state.value.groups ?? []).find(group => group.id === editingGroup?.id)
      const savedDuplicateIds = savedGroup ? duplicateMemberIds(savedGroup.members) : []
      const templateSources = !savedDuplicateIds.length ? (savedGroup?.members ?? []).flatMap(member => {
        const server = diagnosticServers.find(item => item.id === member.serverId && item.specUrl && !item.platformSource && item.enabled !== false)
        return server && member.resourceTemplates?.length ? [{ server, saved: member.resourceTemplates }] : []
      }) : []
      const canReviewTemplates = active && !busy && !conflict && !duplicateIds.length && templateSources.length > 0
      const closeTemplateReview = () => {
        templateRequest.current?.abort()
        templateRequest.current = null
        templateDialog.current?.close()
        setTemplateReview(null)
      }
      async function detectTemplateUpdates() {
        templateRequest.current?.abort()
        const controller = new AbortController()
        templateRequest.current = controller
        const { signal } = controller
        const scope = templateReviewScope
        setTemplateReview({ scope, groupId: savedGroup.id, pending: true, results: [] })
        const results = []
        // 与连接批量测试共用四路发现上限，避免排队占用超时窗口。
        for (let start = 0; start < templateSources.length && !signal.aborted; start += 4) {
          results.push(...await Promise.all(templateSources.slice(start, start + 4).map(async ({ server, saved }) => {
            const serverId = server.id
            if (templateConnectionChanged(serverId)) return { serverId, error: '连接草稿已修改，请先保存连接。' }
            try {
              const { data, catalog } = await readTemplates(serverId, signal)
              if (!signal.aborted) recordDiscovery(server, data)
              return { serverId, rows: saved.map(uri => ({ saved: uri, ...inspectOpenApiTemplate(uri, catalog) })) }
            } catch (error) { return { serverId, error: error.message } }
          })))
          if (!signal.aborted && templateRequest.current === controller) {
            setTemplateReview({ scope, groupId: savedGroup.id, pending: start + 4 < templateSources.length, results: [...results] })
          }
        }
      }
      function updateTemplateDraft(serverId, row, undo = false) {
        const groupId = editingGroup.id
        const member = editingGroup.members.find(item => item.serverId === serverId)
        const selected = member?.resourceTemplates ?? []
        const sameUpdate = update => update.revision === draft.revision && update.groupId === groupId
          && update.serverId === serverId && update.saved === row.saved
        const existing = pendingTemplates.current.find(sameUpdate)
        if (undo) {
          if (!existing || !selected.includes(existing.current)) return
          pendingTemplates.current = pendingTemplates.current.filter(update => !sameUpdate(update))
          const retained = pendingTemplates.current.some(update => update.groupId === groupId && update.serverId === serverId
            && update.current === existing.current)
          editGroup(currentGroupIndex, group => {
            const target = group.members.find(item => item.serverId === serverId)
            const restored = target.resourceTemplates.filter(uri => uri !== existing.current || retained || existing.alreadySelected)
            restored.splice(existing.index, 0, row.saved)
            target.resourceTemplates = [...new Set(restored)]
          })
          return
        }
        if (!selected.includes(row.saved) || !state.writable || conflict) return
        const current = row.item.uriTemplate
        const related = pendingTemplates.current.find(update => update.revision === draft.revision && update.groupId === groupId
          && update.serverId === serverId && update.current === current)
        pendingTemplates.current = [...pendingTemplates.current.filter(update => !sameUpdate(update)), {
          revision: draft.revision, groupId, serverId, saved: row.saved, current, index: selected.indexOf(row.saved),
          alreadySelected: related?.alreadySelected ?? selected.includes(current),
          schema: templateSchemaSignature(row.item.inputSchema),
        }]
        editGroup(currentGroupIndex, group => {
          const target = group.members.find(item => item.serverId === serverId)
          target.resourceTemplates = [...new Set(target.resourceTemplates.map(uri => uri === row.saved ? current : uri))]
        })
      }
      const detectButton = page === 'groups' && <button type="button" disabled={!canReviewTemplates}
        title={templateSources.length ? undefined : '请先保存分组，并选择已启用的直连 OpenAPI 资源模板。'} onClick={() => void detectTemplateUpdates()}>检测接口更新</button>
      const tokenNeeded = page === 'groups' && savedGroup && !duplicateIds.length && !savedDuplicateIds.length && !state.value.sharedToken
      const saveDisabled = busy || !state.writable || !(isDirty || tokenNeeded) || conflict
      const saveButton = className => <button className={className} type="button"
        onClick={() => save()} disabled={saveDisabled}>保存更改</button>
      const stagedTemplate = (serverId, saved) => {
        const selected = editingGroup.members.find(item => item.serverId === serverId)?.resourceTemplates ?? []
        return pendingTemplates.current.find(update => update.revision === draft.revision && update.groupId === editingGroup.id
          && update.serverId === serverId && update.saved === saved && selected.includes(update.current) && !selected.includes(saved))
      }
      const linkReady = !!savedGroup && !duplicateIds.length && !savedDuplicateIds.length
        && !!state.value.sharedToken && draft.sharedToken === state.value.sharedToken
      const linkedMembers = (linkReady ? savedGroup.members : editingGroup?.members ?? []).filter(member => isVisibleMcpId(member.serverId))
      const failedMembers = linkedMembers.filter(member =>
        checkOf(visibleServers.find(server => server.id === member.serverId))?.failed).map(member => member.serverId)
      const uncheckedMembers = linkedMembers.filter(member => {
        const server = visibleServers.find(item => item.id === member.serverId)
        return server && server.enabled !== false && !server.platformComposition && !checkOf(server)
      }).map(member => member.serverId)

      return <section className="mcp-manager">
        <style>{styles}</style>
        {connectionTestTarget && renderToolbar?.(<>
          <button type="button" disabled={!active || busy || batch?.running} onClick={() => void testConnections()} title="按已保存配置测试所有已启用服务，停用服务跳过">{batch?.running ? `连接测试中 ${batch.completed}/${batch.total}` : '连接测试'}</button>
          <span className="harness-mcp-test-summary" role="status">
            {batch && `${batch.running ? '正在检查' : batch.cancelled ? '检查已取消' : '检查完成'} ${batch.completed}/${batch.total} · 成功 ${batch.succeeded} · 部分可用 ${batch.partial} · 失败 ${batch.failed} · 停用跳过 ${batch.skipped}`}
          </span>
        </>, connectionTestTarget)}
        {toolbarTarget && renderToolbar ? renderToolbar(<>{detectButton}{(page === 'groups' || isDirty) && saveButton('harness-primary')}</>, toolbarTarget) : <div className="mcp-toolbar">
          <div><strong>MCP 服务与分组配置</strong><p>保存后新建会话验证连接和工具发现。</p></div>
          <div className="mcp-actions">{detectButton}{saveButton('mcp-primary')}</div>
        </div>}
        {visibleTemplateReview && <dialog className="mcp-template-dialog" ref={templateDialog} aria-labelledby="mcp-template-review-title"
          onCancel={event => { event.preventDefault(); closeTemplateReview() }}>
          <header className="mcp-card-head"><div><h2 id="mcp-template-review-title">检测接口更新</h2>
            <p className="mcp-muted">分组 {visibleTemplateReview.groupId} · 对照已保存的 OpenAPI 资源模板参数</p></div>
            <button type="button" onClick={closeTemplateReview}>关闭</button>
          </header>
          {visibleTemplateReview.pending && <p role="status">正在读取接口规范…</p>}
          {!visibleTemplateReview.pending && !visibleTemplateReview.results.some(result => result.error || result.rows.some(row => row.state !== 'unchanged'))
            && <p role="status">未发现已选模板地址或参数名称的变化。</p>}
          {visibleTemplateReview.results.filter(result => isVisibleMcpId(result.serverId)).map(({ serverId, error, rows = [] }) => <section key={serverId} aria-label={serverId}>
            {error && <p role="status">{serverId}：检测失败。{error}</p>}
            {(error ? templateSources.find(source => source.server.id === serverId)?.saved.map(saved => ({ saved, state: 'unchecked' })) ?? [] : rows)
              .filter(row => row.state !== 'unchanged' && row.state !== 'unchecked' || stagedTemplate(serverId, row.saved)).map(row => {
              const selected = editingGroup.members.find(item => item.serverId === serverId)?.resourceTemplates ?? []
              const staged = stagedTemplate(serverId, row.saved)
              const current = row.item?.uriTemplate
              return <article key={row.saved}>
                <h3>{serverId}{row.item && ` · ${row.item.name}`}</h3>
                <dl><div><dt>已选模板</dt><dd><code>{row.saved}</code></dd></div>
                  {current && <div><dt>当前模板</dt><dd><code>{current}</code></dd></div>}
                  {row.added?.length > 0 && <div><dt>新增参数</dt><dd>{row.added.map(item => `${item.name}（${item.required ? '必填' : '可选'}）`).join('、')}</dd></div>}
                  {row.removed?.length > 0 && <div><dt>移除参数</dt><dd>{row.removed.join('、')}</dd></div>}
                </dl>
                <p>{row.state === 'compatible' ? (row.added.length ? '旧模板可继续调用。' : '仅参数顺序变化，旧模板可继续调用。')
                  : row.state === 'changed' ? '旧模板不可用。采用新版后，请核对调用方的参数。'
                  : row.state === 'ambiguous' ? '发现多个匹配模板，请到分组中核对实际接口。'
                  : row.state === 'unavailable' ? '当前目录没有匹配的资源模板，请在分组中核对接口路径和资源类型。' : ''}</p>
                <div className="mcp-actions">{staged ? <><span>草稿中已采用 <code>{staged.current}</code>。</span>
                  <button type="button" disabled={busy} onClick={() => updateTemplateDraft(serverId, row, true)}>撤销采用</button></>
                  : row.item && <button className="mcp-primary" type="button" disabled={!state.writable || busy || conflict || !selected.includes(row.saved)}
                    onClick={() => updateTemplateDraft(serverId, row)}>采用新版</button>}</div>
              </article>
            })}
          </section>)}
          {!visibleTemplateReview.pending && <div className="mcp-actions"><button type="button" onClick={() => void detectTemplateUpdates()}>重新检测</button></div>}
        </dialog>}
        {conflict && <div className="mcp-note" role="alert">配置已在其他位置更新，当前草稿已保留。原版本保存会发生配置版本冲突。
          <div className="mcp-actions">{button('复制本地草稿', () => copy('draft', draftContent, () => setCopiedDraft(draftContent)))}
            {button('读取最新配置', () => { setRecoveryDraft(structuredClone(draft)); pendingTemplates.current = []; draftBase.current = incomingContent; setDraft({ servers: structuredClone(state.value.servers ?? []), groups: structuredClone(state.value.groups ?? []), sharedToken: state.value.sharedToken ?? '', revision: state.revision }); setCopiedDraft('') }, copiedDraft !== draftContent)}{copyFeedback('draft', draftContent)}</div>
        </div>}
        {recoveryDraft && <div className="mcp-note">之前的草稿已保留，可复制后手工对照最新配置。
          <div className="mcp-actions">{button('复制保留草稿', () => copy('recovery', JSON.stringify(recoveryDraft)))}{copyFeedback('recovery', JSON.stringify(recoveryDraft))}</div>
        </div>}
        {status && <p className="mcp-status" role="status">{status}</p>}
        <div className="mcp-shell">
          {!view && <nav className="mcp-tabs" aria-label="MCP 配置管理页面">
            <button type="button" aria-current={page === 'servers' ? 'page' : undefined} onClick={() => setPage('servers')}>MCP 服务器 <small>{draft.servers.length}</small></button>
            <button type="button" aria-current={page === 'groups' ? 'page' : undefined} onClick={() => setPage('groups')}>工具分组 <small>{draft.groups.length}</small></button>
            <button type="button" aria-current={page === 'connection' ? 'page' : undefined} onClick={() => setPage('connection')}>工具与资源</button>
          </nav>}
          <div className="mcp-content">
            {page === 'servers' && <>
              <div className="mcp-layout mcp-service-layout">
                <aside className="mcp-card mcp-sidebar" aria-label="服务器列表">
                  <label className="mcp-service-search">查找服务<input type="search" value={serverQuery} onChange={event => setServerQuery(event.target.value)} placeholder="查找服务或用途" /></label>
                  <span className="mcp-service-count">服务 · {shownServers.length}</span>
                  {filteredServers.map(({ server, index }) => {
                    const check = checkOf(server)
                    const contract = contractOf(server)
                    const badge = serverDraftChanged(server) ? ['修改未保存', 'changed']
                      : server.enabled === false ? ['已停用', 'neutral']
                      : check?.pending ? ['检查中', 'neutral']
                      : connectionIssue(server) ? [connectionIssue(server), 'changed']
                      : contract && contract.state !== 'ready' && contractLabels[contract.state] ? [contractLabels[contract.state], 'failed']
                      : check?.failed ? ['检查失败', 'failed']
                      : check?.empty ? ['无可用接口', 'changed']
                      : check?.partial ? ['部分可用', 'changed']
                      : check ? [check.kind === 'platform' ? '平台目录已读取' : check.kind === 'openapi' ? '规范已读取' : '连接已验证', 'verified']
                      : contract?.state === 'ready' ? [contractLabels.ready, 'verified']
                      : checks[server.id] ? ['配置已变，需重查', 'changed']
                      : server.platformComposition ? ['平台服务', 'neutral']
                      : ['连接待检查', 'neutral']
                    return <button key={index} className="mcp-list-item" data-server-id={server.id} type="button" aria-current={currentServerIndex === index ? 'true' : undefined} onClick={() => { setActiveServer(index); setServicePane('connection'); onSelectServerId?.(server.id) }}>
                      <span className="mcp-service-title">{server.platformComposition ? server.description || '工具组合编排' : server.serverName || server.id || '新服务器'}</span>
                      {server.platformComposition ? <span className="mcp-service-desc">{publishedToolsOf(server).length} 个已发布编排 · {server.builtinTools?.length ?? 0} 个内置查询工具</span> : server.description?.trim() && server.description.trim() !== (server.serverName || server.id || '').trim() && <span className="mcp-service-desc">{server.description}</span>}
                      <span className="mcp-service-badge" data-state={badge[1]}>{badge[0]}</span>
                    </button>
                  })}
                  {shownServers.length > 0 && filteredServers.length === 0 && <p className="mcp-muted">没有匹配的服务，请调整搜索内容。</p>}
                  <button className="mcp-add" type="button" onClick={addServer}>＋ 新增服务器</button>
                </aside>
                <div className="mcp-mobile-service-picker"><label>当前服务<select value={editingServer ? currentServerIndex : -1} onChange={event => { const index = Number(event.target.value); setActiveServer(index); setServicePane('connection'); onSelectServerId?.(visibleServers[index]?.id) }}>
                  <option value={-1}>请选择服务</option>{shownServers.map(({ server, index }) => <option key={index} value={index}>{server.platformComposition ? server.description || server.id : server.serverName || server.id || '新服务器'}</option>)}
                </select></label><button type="button" onClick={addServer}>接入服务</button></div>
                {editingServer?.platformComposition ? <div className="mcp-card">
                  <div className="mcp-card-head"><h3>{editingServer.description || '工具组合编排'}</h3></div>
                  <div className="mcp-service-facts" aria-label="当前服务检查范围"><span>配置：平台工具目录</span><span>{currentCheck?.pending ? '目录检查中' : currentCheck?.failed ? '目录检查失败' : currentCheck?.partial ? '目录部分可用' : currentCheck ? '平台目录已读取' : '目录待检查'} · 工具调用待验证</span>{currentCheck?.at && <span>最近检查 {currentCheck.at}</span>}{currentCheck?.reason && <span role="alert">{currentCheck.reason}</span>}</div>
                  <section className="mcp-section"><h3>已发布编排 · {publishedToolsOf(editingServer).length}</h3>{publishedToolsOf(editingServer).length ? <ul className="mcp-catalog">{publishedToolsOf(editingServer).map(tool => <li key={tool.toolName || tool.name}><strong>{tool.toolName || tool.name}</strong>{tool.description && <small>{tool.description}</small>}</li>)}</ul> : <p className="mcp-muted">当前没有已发布编排。</p>}</section>
                  {!!editingServer.builtinTools?.length && <section className="mcp-section"><h3>平台内置 · 运行查询 · {editingServer.builtinTools.length}</h3><ul className="mcp-catalog">{editingServer.builtinTools.map(tool => <li key={tool.toolName || tool.name}><strong>{tool.toolName || tool.name}</strong>{tool.description && <small>{tool.description}</small>}</li>)}</ul></section>}
                </div> : editingServer ? <div className="mcp-card">
                  <div className="mcp-card-head"><div><h3>{editingServer.serverName || editingServer.id || '新服务器'}</h3>{editingServer.description?.trim() && editingServer.description.trim() !== (editingServer.serverName || editingServer.id || '').trim() && <p className="mcp-muted">{editingServer.description}</p>}</div>
                    <div className="mcp-actions">{!connectionTestTarget && <button type="button" disabled={busy || !editingServer.id || serverDraftChanged(editingServer) || editingServer.enabled === false} onClick={() => void callTest(editingServer.id)}>连接测试</button>}<button className="mcp-primary" type="button" disabled={!editingServer.id} onClick={() => openDiagnostic(editingServer.id)}>调试工具</button><label className="mcp-switch"><input type="checkbox" checked={editingServer.enabled !== false} onChange={event => editServer(currentServerIndex, 'enabled', event.target.checked)} />启用</label></div>
                  </div>
                  <div className="mcp-service-summary" aria-label="当前服务状态">
                    <article><small>连接状态</small><strong>{serverDraftChanged(editingServer) ? '配置未保存' : currentCheck?.pending ? '检查中' : currentCheck?.failed ? '检查失败' : currentCheck?.empty ? '无可用接口' : currentCheck?.partial ? '部分可用' : currentCheck ? currentCheck.kind === 'openapi' ? '规范已读取' : '连接成功' : '待检查'}</strong></article>
                    <article><small>工具发现</small><strong>{currentCheck?.tools !== undefined ? `${currentCheck.tools} 个工具` : '待核对'}</strong></article>
                    {currentCheck && !currentCheck.pending && !currentCheck.failed && <article><small>资源与模板</small><strong>{currentCheck.resources ?? '未知'} 个资源 · {currentCheck.templates ?? '未知'} 个模板</strong></article>}
                  </div>
                  <p className="mcp-service-scope">{checks[editingServer.id]?.at ? `最近检查 ${checks[editingServer.id].at}。${!currentCheck ? '配置已变化，旧结果已过期，请重新检查。' : ''}` : ''}{serverDraftChanged(editingServer) ? '当前配置未保存，连接测试使用已保存配置；保存后可检查新配置。' : '连接检查只确认接口读取与工具枚举；实际调用和业务结果待验证。'}{currentCheck?.reason && <span role="alert">{currentCheck.reason}</span>}</p>
                  {openApiDiagnostics(currentCheck?.openapiDiscovery)}
                  {currentContract && (contractLabels[currentContract.state] || currentContract.drift?.length > 0) && <div>
                    <p role="status">{currentContract.state === 'ready' && currentContract.drift?.length ? '合同已确认' : contractLabels[currentContract.state]}
                      {currentContract.drift?.length > 0 && <> · {currentContract.state === 'ready' ? '已移除工具' : '待复核工具'} {currentContract.drift.join('、')}</>}
                      {currentContract.stage && contractStages[currentContract.stage] && <> · {contractStages[currentContract.stage]}</>}
                      {currentContract.state !== 'ready' && <> · {currentContract.lkgDigest ? '已保留上次通过的合同记录' : '等待首次验证目录'}</>}
                      {currentContract.at && <> · 最近合同探测 <time dateTime={currentContract.at}>{currentContract.at}</time></>}
                    </p>
                    {currentContract.state === 'auth_failed' && servicePane !== 'connection' && <button type="button" onClick={() => setServicePane('connection')}>更新凭据</button>}
                    {currentContract.pendingDigest && state.writable && form.acceptContract && <button type="button" disabled={acceptingContract || editingServer.enabled === false}
                      title={currentContract.pendingDigest} onClick={() => void acceptCurrentContract()}>确认新合同</button>}
                  </div>}
                  <nav className="mcp-service-tabs" aria-label="服务详情"><button type="button" aria-current={servicePane === 'connection' ? 'page' : undefined} onClick={() => setServicePane('connection')}>连接配置</button><button type="button" aria-current={servicePane === 'tools' ? 'page' : undefined} onClick={() => setServicePane('tools')}>工具与调试</button></nav>
                  {servicePane === 'tools' && <section className="mcp-section"><h3>已发现的工具</h3>{currentTools.length ? <ul className="mcp-discovered-list">{currentTools.map(tool => <li key={tool.name}><div><strong>{tool.name}</strong>{tool.description && <p className="mcp-muted">{tool.description}</p>}</div><button type="button" onClick={() => openDiagnostic(editingServer.id, tool.name)}>调试</button></li>)}</ul> : <p className="mcp-muted">{currentCheck?.failed ? '最近一次检查失败，暂不能列出当前配置的工具。' : '当前配置尚无已验证的工具目录。保存配置后运行连接测试，才能显示实际发现的工具。'}</p>}</section>}
                  {servicePane === 'connection' && <>
                  <section className="mcp-section"><h3>基本信息</h3><div className="mcp-fields">
                    <label className="mcp-field">ID{input(editingServer.id, value => editServer(currentServerIndex, 'id', value), { placeholder: '例如 sec-ops-api' })}</label>
                    <label className="mcp-field">描述（可选）{input(editingServer.description, value => editServer(currentServerIndex, 'description', value))}</label>
                    <label className="mcp-field">直连服务名称（可选）{input(editingServer.serverName, value => editServer(currentServerIndex, 'serverName', value))}<small>为空时使用服务 ID；分组链接使用分组 ID 作为连接名。</small></label>
                    <label className="mcp-field">接入方式<select value={'specUrl' in editingServer ? 'openapi' : 'mcp'} onChange={event => switchServerType(currentServerIndex, event.target.value)}>
                      <option value="openapi">OpenAPI 接口规范</option><option value="mcp">现成 MCP 连接</option>
                    </select></label>
                  </div></section>
                  {'specUrl' in editingServer ? <section className="mcp-section"><h3>OpenAPI 接口</h3><p className="mcp-muted">保存后，接口规范中的操作会自动生成 MCP 工具或资源；服务器内全部开放。规范先匿名读取，遇 401/403 再用已配置的授权重试；业务接口始终按授权方式调用。</p><div className="mcp-fields">
                    <label className="mcp-field mcp-wide">OpenAPI 接口规范地址{input(editingServer.specUrl, value => editServer(currentServerIndex, 'specUrl', value), { placeholder: 'https://服务地址/openapi.json' })}</label>
                    <label className="mcp-field mcp-tls-option"><span><input type="checkbox" checked={editingServer.insecureSkipVerify !== false}
                      onChange={event => editServer(currentServerIndex, 'insecureSkipVerify', event.target.checked)} /> 忽略 HTTPS 证书校验（等同 curl -k）</span>
                      <small>默认忽略证书校验；取消勾选后严格校验。私有 CA 可在启动平台前通过 NODE_EXTRA_CA_CERTS 指定。</small></label>
                    <label className="mcp-field">授权方式<select value={editingServer.authType || (editingServer.apiKey ? 'legacy' : 'credential')} onChange={event => editServer(currentServerIndex, 'authType', event.target.value)}>
                      {!editingServer.authType && editingServer.apiKey && <option value="legacy">按规范匹配（旧配置）</option>}
                      <option value="credential">凭据授权</option><option value="login">用户名密码登陆授权</option>
                    </select></label>
                    {editingServer.authType === 'login' ? <>
                      <label className="mcp-field mcp-wide">登录接口地址{input(editingServer.loginUrl, value => editServer(currentServerIndex, 'loginUrl', value), { placeholder: 'https://…/login' })}</label>
                      <label className="mcp-field">用户名{input(editingServer.loginUsername, value => editServer(currentServerIndex, 'loginUsername', value), { autoComplete: 'username' })}</label>
                      <label className="mcp-field">密码{input(editingServer.loginPassword, value => editServer(currentServerIndex, 'loginPassword', value), { type: 'password', autoComplete: 'new-password' })}</label>
                      <label className="mcp-field">令牌响应字段路径{input(editingServer.loginTokenPath, value => editServer(currentServerIndex, 'loginTokenPath', value), { placeholder: '默认 token，也可填写 data.access_token' })}</label>
                      <p className="mcp-muted mcp-wide">以 JSON 的 username、password 字段登录；凭据按 OpenAPI 安全声明发送。规范发现遇 401 可重新登录一次；已派发的业务调用不自动重放。</p>
                    </> : <>
                      <label className="mcp-field">凭据 Header 字段<select value={commonHeaders.includes(editingServer.authHeader ?? 'Authorization') ? (editingServer.authHeader ?? 'Authorization') : 'custom'} onChange={event => editServer(currentServerIndex, 'authHeader', event.target.value === 'custom' ? '' : event.target.value)}>
                        {commonHeaders.map(name => <option key={name} value={name}>{name}</option>)}<option value="custom">自定义字段</option>
                      </select></label>
                      {!commonHeaders.includes(editingServer.authHeader ?? 'Authorization') && <label className="mcp-field">自定义 Header 字段名{input(editingServer.authHeader, value => editServer(currentServerIndex, 'authHeader', value), { placeholder: 'X-Custom-Token' })}</label>}
                      <label className="mcp-field mcp-wide">凭据（可选）{input(editingServer.apiKey, value => editServer(currentServerIndex, 'apiKey', value), { type: 'password', autoComplete: 'new-password' })}<small>默认将凭据原文写入 Authorization；若接口要求 Bearer，请在凭据中包含 Bearer 前缀。</small></label>
                    </>}
                  </div></section> : <><section className="mcp-section"><h3>连接设置</h3><p className="mcp-muted">填写 Streamable HTTP MCP URL；需要鉴权时添加请求 Header，例如 Authorization: Bearer …。保存后新建会话生效。</p><div className="mcp-fields">
                    <label className="mcp-field mcp-wide">MCP URL{input(editingServer.url, value => editServer(currentServerIndex, 'url', value), { placeholder: 'https://…/mcp' })}</label>
                    {(editingServer.headers ?? []).map((header, index) => <React.Fragment key={index}>
                      <label className="mcp-field">Header 名称 {index + 1}{input(header.name, value => editServer(currentServerIndex, 'headers', editingServer.headers.map((item, at) => at === index ? { ...item, name: value } : item)), { placeholder: 'Authorization' })}</label>
                      <label className="mcp-field">Header 值 {index + 1}{input(header.value, value => editServer(currentServerIndex, 'headers', editingServer.headers.map((item, at) => at === index ? { ...item, value } : item)), { type: 'password', autoComplete: 'new-password' })}</label>
                      <div className="mcp-wide">{button(`删除 Header ${index + 1}`, () => editServer(currentServerIndex, 'headers', editingServer.headers.filter((_, at) => at !== index)))}</div>
                    </React.Fragment>)}
                    <div className="mcp-wide">{button('＋ 添加请求 Header', () => editServer(currentServerIndex, 'headers', [...(editingServer.headers ?? []), { name: '', value: '' }]))}</div>
                  </div></section>
                  <section className="mcp-section"><h3>工具范围</h3><div className="mcp-fields">
                    <label className="mcp-field">开放方式<select value={editingServer.tools?.mode ?? 'all'} onChange={event => editServer(currentServerIndex, 'tools', { mode: event.target.value, names: editingServer.tools?.names ?? [] })}>
                      <option value="all">全部工具</option><option value="selected">仅指定工具</option>
                    </select></label>
                    {editingServer.tools?.mode === 'selected' && <div className="mcp-wide" data-tool-scope>
                      <label className="mcp-field">选择开放的工具<input type="search" value={scopeQuery} placeholder="搜索工具名称或说明" onChange={event => setScopeQueries(previous => ({ ...previous, [editingServer.id]: event.target.value }))} /></label>
                      {scopeCatalog === undefined && <p className="mcp-muted">请保存连接配置后，在“工具与调试”中检查连接，再从目录勾选。已有选择继续保留。</p>}
                      {scopeOptions.map(tool => <label className="mcp-check" key={tool.name}>
                        <input type="checkbox" checked={scopeNames.includes(tool.name)} onChange={event => editServer(currentServerIndex, 'tools', { mode: 'selected', names: event.target.checked ? [...scopeNames, tool.name] : scopeNames.filter(name => name !== tool.name) })} />
                        <span>{tool.name}{tool.unavailable ? '（尚未核对）' : tool.description ? ` · ${tool.description}` : ''}</span>
                      </label>)}
                      {!scopeOptions.length && <p className="mcp-muted">{scopeQuery.trim() ? '没有匹配的工具。' : scopeCatalog === undefined ? '尚未读取工具目录。' : '此服务未返回工具。'}</p>}
                      {!scopeNames.length && <p className="mcp-muted">尚未选择工具；保存后此服务不开放工具。</p>}
                    </div>}
                  </div><p className="mcp-muted">工具仍受业务 Guard 限制；子智能体的 toolFilter 可按角色进一步收紧。</p></section></>}
                  </>}
                  <div className="mcp-actions"><button className="mcp-danger" type="button" onClick={() => {
                    if (!window.confirm(`删除服务器「${editingServer.serverName || editingServer.id}」及其分组引用？`)) return
                    const serverId = editingServer.id
                    clearCheck(serverId)
                    const nextIndex = Math.max(0, currentServerIndex - 1)
                    onSelectServerId?.(visibleServers.filter((_, at) => at !== currentServerIndex)[nextIndex]?.id)
                    setDraft(previous => ({ ...previous, servers: previous.servers.filter((_, at) => at !== currentServerIndex), groups: previous.groups.map(group => ({ ...group, members: group.members.filter(member => member.serverId !== serverId) })) }))
                    setActiveServer(nextIndex)
                  }}>删除服务器</button></div>
                </div> : <div className="mcp-card mcp-empty"><strong>{hiddenServer ? '旅程测试服务已隐藏' : selectedServerId ? '指定服务不存在' : '暂无服务器'}</strong><p>{hiddenServer ? '打开“显示旅程测试配置”查看服务。' : selectedServerId ? '请选择其他服务，或检查此链接。' : '从左侧新增一个 MCP 服务器。'}</p></div>}
              </div>
            </>}
            {page === 'groups' && <>
              <div className="mcp-card" style={{ marginBottom: 16 }}>
                <h3>统一访问 Token</h3><p className="mcp-muted">平台自动准备，分组和智能体 MCP 链接共用。轮换并保存后旧 Token 立即失效。</p>
                <div className="mcp-fields"><label className="mcp-field mcp-wide">Token{input(draft.sharedToken, () => {}, { type: tokenVisible ? 'text' : 'password', readOnly: true, placeholder: '保存配置时自动准备', autoComplete: 'off', id: 'mcp-shared-token' })}</label></div>
                <div className="mcp-actions">
                  {button('轮换 Token', () => {
                    if (draft.sharedToken && !window.confirm('更换 Token 并保存后，旧 Token 立即失效。继续？')) return
                    const bytes = new Uint8Array(32)
                    window.crypto.getRandomValues(bytes)
                    setDraft(previous => ({ ...previous, sharedToken: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('') }))
                    setStatus('新 Token 已生成；请点击「保存更改」使其生效。')
                  }, !draft.sharedToken)}
                  {button(tokenVisible ? '隐藏' : '显示', () => setTokenVisible(value => !value), !draft.sharedToken)}
                  {button('复制 Token', () => copy('token', draft.sharedToken), !draft.sharedToken)}{copyFeedback('token', draft.sharedToken)}
                </div>
              </div>
              <div className="mcp-layout">
                <aside className="mcp-card mcp-sidebar" aria-label="分组列表">
                  {shownGroups.map(({ group, index }) => <button key={index} className="mcp-list-item" type="button" aria-current={currentGroupIndex === index ? 'true' : undefined} onClick={() => setActiveGroup(index)}>
                    <strong>{group.id || '新分组'}</strong><small>{group.members.reduce((count, member) => count + (member.names?.length ?? 0), 0)} 个工具 · {group.members.reduce((count, member) => count + (member.resourceUris?.length ?? 0), 0)} 个资源 · {group.members.reduce((count, member) => count + (member.resourceTemplates?.length ?? 0), 0)} 个模板</small>
                  </button>)}
                  <button className="mcp-add" type="button" onClick={() => { setActiveGroup(draft.groups.length); setDraft(previous => ({ ...previous, groups: [...previous.groups, emptyGroup()] })) }}>＋ 新增分组</button>
                </aside>
                {editingGroup ? <div className="mcp-card">
                  <div className="mcp-card-head"><h3>{editingGroup.id || '新分组'}</h3></div>
                  <section className="mcp-section"><div className="mcp-fields"><label className="mcp-field">分组 ID{input(editingGroup.id, value => {
                    if (!savedGroup) editGroup(currentGroupIndex, group => { group.id = value })
                  }, { readOnly: Boolean(savedGroup) })}{savedGroup && <small>保存后 ID 固定。使用新 ID 时请删除此分组并重新创建。</small>}</label></div>
                    {/^[A-Za-z0-9_-]{1,32}$/.test(editingGroup.id) && <div className="mcp-actions"><span className="mcp-muted">MCP 链接</span>{linkReady && <code className="mcp-link">{new URL(`mcp/groups/${editingGroup.id}/v2`, state.publicUrl ?? document.baseURI).href}</code>}
                      {button('调试分组', () => openGroupDiagnostic(savedGroup.id), !linkReady)}
                      {button('复制分组链接', () => copy(`group:${editingGroup.id}`, new URL(`mcp/groups/${editingGroup.id}/v2`, state.publicUrl ?? document.baseURI).href), !linkReady)}
                      {copyFeedback(`group:${editingGroup.id}`, new URL(`mcp/groups/${editingGroup.id}/v2`, state.publicUrl ?? document.baseURI).href)}</div>}
                    {linkReady && <p className="mcp-muted">分组地址已生成。链接存在只证明访问入口；所选来源的工具和资源仍需逐项发现。</p>}
                    {!!failedMembers.length && <p className="mcp-note" role="alert">来源 {failedMembers.join('、')} 最近一次发现失败；这些来源的工具和资源当前不可用，其他已发现来源可继续使用。</p>}
                    {!!uncheckedMembers.length && <p className="mcp-muted">来源 {uncheckedMembers.join('、')} 尚未检查当前配置；已保存的选择不代表工具已发现。</p>}
                    {!!nameConflicts.length && <div className="mcp-note" role="alert">以下同名接口不会发布，请调整选择；其他工具可继续使用。{nameConflicts.map(([name, entries]) => <p key={name}><strong>{name}</strong>：{[...entries.values()].join('；')}</p>)}</div>}
                    {editingGroup.id && !/^[A-Za-z0-9_-]{1,32}$/.test(editingGroup.id) && <p className="mcp-muted">分组 ID 须为 1–32 个字母、数字、下划线或连字符。</p>}
                    {!!duplicateIds.length && <div className="mcp-note">服务 {duplicateIds.join('、')} 在此分组中有重复成员，v2 链接不可用。合并会对工具、资源 URI 和资源模板取并集，并改变旧版分组的目标摘要；请保存后重新发现工具。
                      <div className="mcp-actions">{button('合并同源成员', () => mergeDuplicateMembers(currentGroupIndex))}</div></div>}
                    {!duplicateIds.length && !!savedDuplicateIds.length && <div className="mcp-muted">重复成员已在草稿中合并；保存并等待配置刷新后，v2 链接才可使用。</div>}
                    {!savedGroup && !duplicateIds.length && <p className="mcp-muted">此分组尚未保存。保存后会生成可用链接。</p>}
                    {!!tokenNeeded && <div className="mcp-muted">保存配置时自动准备访问 Token 和分组链接。</div>}
                    {!!savedGroup && !duplicateIds.length && !savedDuplicateIds.length && !!state.value.sharedToken && draft.sharedToken !== state.value.sharedToken && <p className="mcp-muted">保存新 Token 后即可复制分组链接。</p>}
                    {linkReady && isDirty && <p className="mcp-muted">当前草稿尚未保存；链接仍使用上次保存的配置。</p>}
                    <p className="mcp-muted">通过 Authorization: Bearer &lt;统一访问 Token&gt; 调用。分组作为对外命名边界：工具使用原始名称，DSH 连接名使用完整分组 ID，仅添加一次分组命名空间。DSH 名称超过 64 个字符或含不支持的字符时会缩短。</p>
                  </section>
                  <section className="mcp-section"><h3>选择开放的工具与资源</h3><p className="mcp-muted">发现使用上次保存的服务配置；名称下方显示原始标识、URI 与分组工具名。OpenAPI 同一接口合并显示 HTTP 方法和路径，可分别开放工具调用与资源读取；同时勾选只发布一个工具，资源仍可读取。筛选不更改勾选结果。</p>
                    {shownServers.map(({ server, index }) => {
                      const members = editingGroup.members.filter(item => item.serverId === server.id)
                      const selected = Object.fromEntries(['names', 'resourceUris', 'resourceTemplates'].map(field =>
                        [field, [...new Set<string>(members.flatMap(member => member[field] ?? []))]]))
                      const needsMerge = members.length > 1
                      const resources = discoveredResources[server.id]
                      const discoveredTools = server.platformComposition ? compositionTools(server).filter(tool => tool.name) : discovered[server.id]
                      const query = selectionQueries.get(server.id) ?? ''
                      const keyword = query.trim().toLowerCase()
                      const catalogs = [
                        { field: 'names', title: '工具', key: 'name', discovered: discoveredTools },
                        { field: 'resourceUris', title: '资源 URI', key: 'uri', discovered: resources?.resourceUris },
                        { field: 'resourceTemplates', title: '资源模板', key: 'uriTemplate', discovered: resources?.resourceTemplates },
                      ]
                      const sections = catalogs.map(section => {
                        type CatalogItem = { name?: string; title?: string; httpOperation?: { method: string; path: string }
                          groupToolName?: string; groupPublicNames?: Record<string, string>; originLabel?: string }
                        const catalog = new Map<string, CatalogItem>((section.discovered ?? []).map(item => [item[section.key], item] as [string, CatalogItem]))
                        const items = [...new Set<string>([...selected[section.field], ...catalog.keys()])]
                          .filter(value => !server.platformComposition || section.field !== 'names' || isVisibleMcpId(value)).map(value => {
                          const item = catalog.get(value)
                          const operation = server.specUrl ? item?.httpOperation : undefined
                          const nativeSelected = section.field !== 'names' && operation && discoveredTools?.some(candidate => candidate.name === item.name
                            && candidate.httpOperation?.method === operation.method && candidate.httpOperation?.path === operation.path) && selected.names.includes(item.name)
                            && (server.tools?.mode !== 'selected' || server.tools.names.includes(item.name))
                          const publishedName = nativeSelected ? discoveredTools.find(tool => tool.name === item.name)?.groupToolName : item?.groupToolName
                          const fullName = publishedName && `mcp__${editingGroup.id}__${publishedName}`
                          const publicName = item?.groupPublicNames?.[editingGroup.id]
                          const shortened = fullName && (fullName.length > 64 || /[^A-Za-z0-9_-]/.test(fullName))
                          const compatible = !item && server.specUrl && !server.platformSource && section.field === 'resourceTemplates'
                            && selected.resourceTemplates.includes(value) && inspectOpenApiTemplate(value, section.discovered ?? []).state === 'compatible'
                          return { value, item, compatible, label: item?.title || item?.name || value,
                            operation, choices: [{ field: section.field, value, title: section.field === 'names' ? '工具调用' : section.field === 'resourceUris' ? '资源读取' : '资源模板读取' }],
                            searchNames: [item?.groupToolName],
                            details: [...new Set([item?.originLabel, item?.name, value, publishedName,
                              fullName && (shortened && !publicName
                                ? `DSH 展开名：${fullName}（${fullName.length} 字符，保存并重新发现后显示最终名称）`
                                : `DSH：${publicName || fullName}（展开前 ${fullName.length} 字符${shortened ? '，由 DSH 缩短' : ''}）`)].filter(Boolean))] }
                        })
                        return { ...section, items, merged: [], visibleItems: [] as typeof items }
                      })
                      const operations = new Map()
                      for (const section of sections) section.items = section.items.filter(row => {
                        if (!row.operation) return true
                        const key = JSON.stringify([row.item.name, row.operation.method, row.operation.path])
                        const existing = operations.get(key)
                        if (!existing) { operations.set(key, row); return true }
                        existing.choices.push(...row.choices)
                        existing.details = [...new Set([...existing.details, ...row.details])]
                        existing.searchNames.push(...row.searchNames)
                        section.merged.push(existing)
                        return false
                      })
                      const matches = row => [row.label, ...row.details, ...row.searchNames, row.operation?.method, row.operation?.path].join(' ').toLowerCase().includes(keyword)
                      for (const section of sections) section.visibleItems = section.items.filter(matches)
                      const selectedCount = selected.names.length + selected.resourceUris.length + selected.resourceTemplates.length
                      return <details className="mcp-server-tools" key={server.id || index} data-server-id={server.id}>
                        <summary>{server.serverName || server.id || '新服务器'}<span className="mcp-muted">{selectedCount} 个已选{server.enabled === false ? ' · 已停用' : ''}</span></summary>
                        <div className="mcp-tool-body">
                          <div className="mcp-selection-row">
                            <p className="mcp-muted">服务器 ID：{server.id || '未设置 ID'}</p>
                            <div className="mcp-selection-search">
                              <input type="search" aria-label={`筛选服务 ${server.id || '未设置 ID'} 的工具与资源`} placeholder="按名称、标识、URI、HTTP 方法或路径筛选" value={query} onChange={event => setSelectionQueries(previous => new Map(previous).set(server.id, event.target.value))} />
                              {query && <button type="button" aria-label="清空筛选" title="清空筛选" onClick={event => {
                                setSelectionQueries(previous => new Map(previous).set(server.id, ''))
                                ;(event.currentTarget.previousElementSibling as HTMLInputElement | null)?.focus()
                              }}>×</button>}
                            </div>
                          </div>
                          {server.enabled === false && <p className="mcp-muted">此来源已停用，所选能力不会通过分组开放。</p>}
                          {needsMerge && <p className="mcp-muted">此来源有重复成员，请先合并再编辑选择。</p>}
                          {!server.platformComposition && <button className="mcp-quiet" type="button" onClick={() => void callTest(server.id)} disabled={busy || batch?.running || !server.id || server.enabled === false}>发现工具与资源</button>}
                          {sections.filter(section => section.items.length || !section.merged.length).map(section => <section key={section.field}><h4>{section.title}</h4>
                            {section.visibleItems.length ? <div className="mcp-tools">{section.visibleItems.map(({ value, item, compatible, label, details, operation, choices }) => {
                              const info = <span className="mcp-check-info"><span>{label}{selected[section.field].includes(value) && Array.isArray(section.discovered) && !item
                                && <span className="mcp-muted">{compatible ? '（旧模板可用）' : '（当前未发现）'}</span>}</span>
                                {operation && <span className="mcp-http-operation"><strong>{operation.method}</strong><code>{operation.path}</code></span>}
                                {details.filter(detail => detail !== label).map(detail => <small className="mcp-muted" key={detail}>{detail}</small>)}
                              </span>
                              const checkbox = choice => <input type="checkbox" checked={selected[choice.field].includes(choice.value)} disabled={needsMerge} onChange={() => toggleSelection(currentGroupIndex, server.id, choice.field, choice.value)} />
                              return choices.length === 1 ? <label className="mcp-check" key={value}>{checkbox(choices[0])}{info}</label>
                                : <div className="mcp-check mcp-operation" key={value} role="group" aria-label={label}>{info}<div className="mcp-operation-options">{choices.map(choice => <label key={choice.field}>{checkbox(choice)}{choice.title}</label>)}</div></div>
                            })}</div>
                              : section.merged.some(matches) ? <p className="mcp-muted">匹配接口的资源选项已合并显示在工具条目中。</p>
                              : section.items.length ? <p className="mcp-muted">没有匹配项。</p>
                              : <p className="mcp-muted">{section.discovered === undefined ? '尚未发现，或此服务未提供该列表。' : '没有可选项目。'}</p>}
                            {section.discovered === undefined && selected[section.field].length > 0 && <p className="mcp-muted">已保存的选择尚无法通过当前发现结果核对。</p>}
                          </section>)}
                        </div>
                      </details>
                    })}
                    {editingGroup.members.filter(member => !visibleServers.some(server => server.id === member.serverId)).map(member => <p className="mcp-note" key={member.serverId}>已选来源 {member.serverId} 不在服务列表中；请恢复该服务或取消此分组引用。</p>)}
                    {!shownServers.length && <p className="mcp-note">请先添加 MCP 服务器。</p>}
                  </section>
                  <div className="mcp-actions"><button className="mcp-danger" type="button"
                    disabled={busy || Boolean(savedGroup) && (!state.writable || conflict)}
                    onClick={() => deleteGroup(editingGroup, currentGroupIndex, savedGroup)}>删除分组</button></div>
                </div> : <div className="mcp-card mcp-empty"><strong>{hiddenGroup ? '旅程测试分组已隐藏' : '暂无分组'}</strong><p>{hiddenGroup ? '打开“显示旅程测试配置”查看分组。' : '从左侧新增工具与资源分组。'}</p></div>}
              </div>
            </>}
            {page === 'connection' && <div className="mcp-debug-workbench">
              <div className="mcp-card mcp-debug-target">
                {objectSelect({ label: '调试对象', value: isGroup ? `group:${diagnosticId}` : `server:${diagnosticId}`, options: [...diagnosticServers.map(server => ({ value: `server:${server.id}`, label: server.serverName || server.id, description: server.specUrl ? `${server.id} · OpenAPI 规范地址：${server.specUrl}` : server.id, group: '服务' })), ...diagnosticGroups.map(group => ({ value: `group:${group.id}`, label: group.id, group: '已保存分组' }))], onChange: value => { if (value.startsWith('group:')) { setSelected(value); onSelectGroupId?.(value.slice(6)) } else { setSelected(value.slice(7)); onSelectServerId?.(value.slice(7)) } } })}
                <div><span className="mcp-muted">使用已保存配置{isDirty ? ' · 当前有未保存草稿' : ''}</span>{diagnosticServer?.specUrl && <small className="mcp-muted">OpenAPI 规范地址：{diagnosticServer.specUrl}</small>}{diagnosticGroup && <small className="mcp-muted">分组端点：{new URL(`mcp/groups/${diagnosticGroup.id}/v2`, state.publicUrl ?? document.baseURI).href}</small>}</div>
                {button('发现工具与资源', () => call('test'), busy || batch?.running || !diagnosticId)}
                {!diagnosticId && <p role="alert">{hiddenDiagnostic ? '打开“显示旅程测试配置”查看此调试对象。' : '调试目标不存在或尚未保存，请重新选择。'}</p>}
              </div>
              <section className="mcp-card mcp-debug-selection" aria-label="选择调试能力">
                {openApiDiagnostics(currentCatalog?.openapiDiscovery)}
                <nav className="mcp-service-tabs" aria-label="能力类型">{[['tools', '工具'], ['resources', '资源 URI'], ['templates', '资源模板']].map(([kind, label]) => <button key={kind} type="button" aria-current={debugType === kind ? 'page' : undefined} onClick={() => selectDebugType(kind)}>{label}</button>)}</nav>
                {!currentCatalog ? <p className="mcp-empty">先发现当前对象的工具与资源。</p> : <>
                  {debugType === 'tools' && <>
                    <div className="mcp-debug-selector"><span>工具</span>{objectSelect({ label: '工具', value: toolName, placeholder: '请选择工具', descriptionLines: 2, popupMinWidth: 560, options: diagnosticTools.map(tool => ({ value: tool.name, label: tool.title && tool.title !== tool.name ? `${tool.title} · ${tool.name}` : tool.name, detail: diagnosticServer?.specUrl && tool.httpOperation?.urlTemplate ? `${tool.httpOperation.method} ${tool.httpOperation.urlTemplate}` : undefined, description: tool.description })), onChange: selectDebugTool })}</div>
                    {currentCatalog.toolsUnavailable ? <p className="mcp-note">{currentCatalog.toolsError || '工具列表读取失败，可重新发现。'}</p> : !currentCatalog.tools?.length ? <p className="mcp-muted">没有可调用的工具。</p> : currentTool && description(currentTool.description, toolName)}
                    {currentTool && diagnosticServer?.specUrl && (currentTool.httpOperation?.urlTemplate ? <>
                      <p className="mcp-muted">接口地址模板：<code>{currentTool.httpOperation.method} {currentTool.httpOperation.urlTemplate}</code></p>
                      {button('复制接口地址', () => copy(`tool-url:${targetKey}:${toolName}`, currentTool.httpOperation.urlTemplate))}
                      {copyFeedback(`tool-url:${targetKey}:${toolName}`, currentTool.httpOperation.urlTemplate)}
                    </> : <p className="mcp-note">未获取到接口地址，请重新发现工具与资源。</p>)}
                  </>}
                  {debugType === 'resources' && <>
                    <div className="mcp-debug-selector"><span>资源</span>{objectSelect({ label: '资源', value: uriText, placeholder: '搜索资源名称、URI 或说明', descriptionLines: 2, popupMinWidth: 560, options: (currentCatalog.resources?.resources ?? []).map(item => ({ value: item.uri, label: item.name && item.name !== item.uri ? `${item.name} · ${item.uri}` : item.uri, description: item.description })), onChange: uri => { setUriText(uri); restoreDiagnosticReceipt('resources', uri) } })}</div>
                    {currentCatalog.resources?.unavailable ? <p className="mcp-note">{currentCatalog.resources.error || '资源列表读取失败；可填写已知 URI。'}</p> : !currentCatalog.resources?.resources?.length ? <p className="mcp-muted">没有可列出的资源，可填写已知 URI。</p> : currentResource && description(currentResource.description, uriText)}
                  </>}
                  {debugType === 'templates' && <>
                    <div className="mcp-debug-selector"><span>资源模板</span>{objectSelect({ label: '资源模板', value: templateUri, placeholder: '请选择模板', descriptionLines: 2, popupMinWidth: 560, options: (currentCatalog.resourceTemplates?.resourceTemplates ?? []).map(item => ({ value: item.uriTemplate, label: item.name && item.name !== item.uriTemplate ? `${item.name} · ${item.uriTemplate}` : item.uriTemplate, description: item.description })), onChange: selectDebugTemplate })}</div>
                    {currentCatalog.resourceTemplates?.unavailable ? <p className="mcp-note">{currentCatalog.resourceTemplates.error || '模板列表读取失败，可重新发现。'}</p> : !currentCatalog.resourceTemplates?.resourceTemplates?.length ? <p className="mcp-muted">没有可用的资源模板。</p> : currentTemplate && <>{description(currentTemplate.description, templateUri)}<p className="mcp-muted"><code>{templateUri}</code></p></>}
                  </>}
                </>}
              </section>
              <div className="mcp-debug-layout"><section className="mcp-card mcp-debug-parameters" aria-label="调试参数">
                <h3>{debugType === 'resources' ? '读取资源' : debugType === 'templates' ? '模板参数' : '调用参数'}</h3>
                {!currentCatalog ? <p className="mcp-muted">发现能力后在这里填写参数。</p> : debugType === 'resources' ? <>
                  <label className="mcp-field">资源 URI *{input(uriText, setUriText, { 'aria-label': '资源 URI', placeholder: '选择资源或填写已知 URI' })}</label>
                  <div className="mcp-actions">{button('读取资源', () => call('readResource', { uri: uriText }), busy || !uriText)}</div>
                </> : (debugType === 'tools' ? currentTool : currentTemplate) ? <>
                  <ParameterEditor key={`${targetKey}:${parameterKey}`} schema={parameterSchema} value={debugType === 'tools' ? argumentsText : templateArguments} onChange={debugType === 'tools' ? updateArguments : updateTemplateArguments} label={debugType === 'tools' ? '调用参数' : '模板参数'} disabled={busy} draftState={parameterDrafts.get(parameterKey)} onDraftStateChange={updateParameterDraft} onValidityChange={setParametersValid}/>
                  <div className="mcp-actions">{debugType === 'tools' ? button('调用工具', () => callTool('callTool'), busy || !parametersValid) : button('读取模板资源', () => {
                    const errors = parameterErrors(parameterSchema, templateArguments)
                    if (!parametersValid || errors.length) { setStatus(errors[0] || '请先修正模板参数中的格式错误。'); return }
                    return call('readResource', { uriTemplate: templateUri, arguments: JSON.parse(templateArguments) })
                  }, busy || !parametersValid)}</div>
                  <details className="mcp-debug-schema"><summary>原始参数定义</summary><pre>{JSON.stringify(parameterSchema ?? {}, null, 2)}</pre></details>
                </> : <p className="mcp-muted">请选择{debugType === 'tools' ? '工具' : '资源模板'}。</p>}
              </section><section className="mcp-card mcp-debug-result" aria-label="本次调试结果"><div className="mcp-card-head"><h3>返回结果</h3>{showResult && <div className="mcp-actions">{button('复制', () => copy('debug-result', JSON.stringify({ ...resultBasis, result }, null, 2)))}{button('下载', downloadResult)}</div>}</div>
                {showResult ? <>
                  <p className="mcp-debug-status" data-phase={resultBasis.phase} role={['failed', 'unknown', 'tool-error'].includes(resultBasis.phase) ? 'alert' : 'status'}>{({ running: '正在请求，等待返回结果…', received: '调用完成', 'tool-error': '工具返回错误', failed: '请求失败', unknown: '结果待核对' })[resultBasis.phase] || '已收到响应'}</p>
                  <p className="mcp-muted">{resultBasis.object} · {resultBasis.capability} · {resultBasis.at}</p>
                  {(resultBasis.targetKey !== targetKey || resultBasis.signature !== diagnosticSignature) && <p className="mcp-note">输入或保存范围已变化，以下是上次提交的结果。</p>}
                  {resultBasis.phase === 'unknown' && <p className="mcp-muted">未收到有效回执，远端可能已执行。请先核对远端结果，再决定是否重新调用。</p>}
                  {resultBasis.message && <p className="mcp-muted">{resultBasis.message}</p>}
                  {result !== null && <>{resultContent(result)}<details className="mcp-debug-schema"><summary>原始响应</summary><pre className="mcp-result">{JSON.stringify(result, null, 2)}</pre></details></>}
                  {copyFeedback('debug-result', JSON.stringify({ ...resultBasis, result }, null, 2))}
                </> : <div className="mcp-empty">尚未调用。{debugType === 'resources' ? '选择资源后点击“读取资源”。' : '填写参数后点击调用按钮。'}</div>}
              </section></div>
              {!isGroup && diagnosticServer?.managementUrl && <details className="mcp-card mcp-debug-legacy"><summary>高级：旧兼容管理 API</summary><p className="mcp-muted">{diagnosticServer.managementUrl}</p><div className="mcp-actions">{button('读取来源', () => call('sources'), busy || !diagnosticId)}</div>
                <section className="mcp-section"><h3>添加来源</h3><div className="mcp-fields"><label className="mcp-field">来源名称{input(specName, setSpecName)}</label><label className="mcp-field">OpenAPI specification URL{input(specUrl, setSpecUrl)}</label></div><div className="mcp-actions">{button('创建来源', () => call('create', { name: specName, specUrl }), busy || !specName || !diagnosticId)}</div></section>
                {sourceList.map(source => <div className="mcp-source" key={source.id}><strong>{source.name}</strong><small>{source.id} · {source.status ?? '状态未知'}</small><div className="mcp-actions">{button('组件', () => { setSourceId(String(source.id)); void call('components', { sourceId: String(source.id) }) }, busy)}{button('刷新', () => call('refresh', { sourceId: String(source.id) }), busy)}{button(source.enabled ? '停用来源' : '启用来源', () => call('toggle', { sourceId: String(source.id), enabled: !source.enabled }), busy)}{button('日志', () => call('logs', { sourceId: String(source.id) }), busy)}</div></div>)}
                <section className="mcp-section"><h3>兼容工具操作</h3><div className="mcp-fields"><label className="mcp-field">来源 ID{input(sourceId, setSourceId)}</label><label className="mcp-field">工具名称{input(legacyToolName, setLegacyToolName)}</label><label className="mcp-field mcp-wide">工具参数 JSON{input(legacyArguments, setLegacyArguments)}</label></div><div className="mcp-actions">{button('预览请求', () => callTool('preview'), busy || !sourceId || !legacyToolName)}{button('执行工具', () => callTool('invoke'), busy || !sourceId || !legacyToolName)}</div></section>
{legacyResult && <pre className="mcp-result">{JSON.stringify(legacyResult, null, 2)}</pre>}              </details>}
            </div>}
          </div>
        </div>
      </section>

      async function callTest(serverId) {
        if (batchRequest.current) return
        const requestId = ++diagnosticRequest.current
        const current = () => diagnosticRequest.current === requestId && diagnosticTarget.current === targetKey
        setBusy(true)
        setStatus('')
        setCatalog(null)
        try {
          const data = await readService(serverId)
          if (!current()) return
          const reconciliation = reconcileGroupSelections(serverId, data)
          const changed = reconciliation.removed.length || reconciliation.migrated.length
          if (changed) setDraft(reconciliation.draft)
          setCatalog({ serverId, data })
          recordDiscovery(savedServers.find(server => server.id === serverId) ?? { id: serverId }, data)
          const counts = [
            Array.isArray(data.tools) ? `${data.tools.length} 个工具` : '工具列表未返回',
            Array.isArray(data.resources?.resources) ? `${data.resources.resources.length} 个资源` : '资源列表未返回',
            Array.isArray(data.resourceTemplates?.resourceTemplates) ? `${data.resourceTemplates.resourceTemplates.length} 个模板` : '模板列表未返回',
          ].join('、')
          const removed = reconciliation.removed.map(category => `${category.label} ${category.values.length} 项（${category.values.join('、')}）`).join('、')
          const unavailable = reconciliation.unavailable.map(category => `${category.label}列表无法核对，原选择已保留`).join('；')
          const migrated = reconciliation.migrated.map(category => `${category.label} ${category.values.length} 项`).join('、')
          const summary = `${migrated ? `已将${migrated}迁移到当前服务地址。` : ''}${removed ? `已移除当前地址未发现的${removed}。` : changed || unavailable ? '' : '当前分组选择与发现结果一致。'}`
          setStatus(`${serverId} 当前服务已发现 ${counts}。${summary}${unavailable ? `${unavailable}。` : ''}${changed ? '当前分组修改尚未保存，请点击“保存更改”。' : ''}`)
        } catch (error) {
          if (!current()) return
          setChecks(previous => ({ ...previous, [serverId]: { at: new Date().toLocaleString(), revision: state.revision, failed: true } }))
          const reason = error instanceof Error ? error.message : String(error)
          setStatus(`${serverId} 连接测试失败：${reason || '服务端未返回失败原因'}`)
        }
        finally { if (current()) setBusy(false) }
      }
    }

    return Manager
}
