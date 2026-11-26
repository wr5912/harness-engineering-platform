export const databaseTheme = `
.harness-database-page{max-width:1720px;margin:auto;padding:20px var(--hep-page-padding) 28px}
.harness-database-page .harness-page-heading{margin-bottom:16px}
.harness-database-page .harness-page-heading button[aria-disabled=true]{opacity:.45;cursor:default}
.harness-database-page h1{margin:0;font-weight:600}
.harness-database-page h2{margin:0;font-size:16px;font-weight:600;overflow-wrap:anywhere}
.harness-database-page p{margin:0;overflow-wrap:anywhere}
.harness-database-page .harness-card{padding:20px}
.harness-db-muted{color:var(--hep-muted)}
.harness-db-tabs{display:flex;gap:8px;border-bottom:1px solid var(--hep-border);margin-bottom:16px}
.harness-platform .harness-db-tabs button{border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--hep-muted)}
.harness-platform .harness-db-tabs button:hover:enabled{border-color:transparent;background:var(--hep-surface-hover,var(--hep-surface-muted));color:var(--hep-link)}
.harness-platform .harness-db-tabs button[aria-selected=true],.harness-platform .harness-db-tabs button[aria-selected=true]:hover:enabled{border-color:var(--hep-brand);color:var(--hep-link);font-weight:600}
.harness-db-layout{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;align-items:start;min-width:0}
.harness-db-layout[data-with-directory=true]{grid-template-columns:240px minmax(0,1fr)}
.harness-db-layout>section{min-width:0}
.harness-db-directory{display:grid;gap:12px}
.harness-db-directory label,.harness-db-filter label,.harness-db-query label{display:grid;gap:8px;min-width:0}
.harness-db-directory label{font-size:16px;font-weight:600}
.harness-db-directory input[type=search]{width:100%;font-size:14px;font-weight:400}
.harness-db-directory-list{display:grid;gap:12px;max-height:min(65dvh,640px);overflow:auto;scrollbar-width:thin;padding:4px}
.harness-db-directory-list h2{color:var(--hep-muted);font-size:12px;margin:0 0 4px;padding:0 8px}
.harness-db-directory-list ul{display:grid;gap:4px;list-style:none;margin:0;padding:0}
.harness-platform .harness-db-directory-list button{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;border-color:transparent;background:transparent;text-align:left;padding:7px 8px}
.harness-platform .harness-db-directory-list button[aria-pressed=true]{border-color:var(--hep-border);background:var(--hep-primary-soft);color:var(--hep-link)}
.harness-db-directory-list button span{min-width:0;overflow-wrap:anywhere}
.harness-db-directory-list button small{flex:none;color:var(--hep-muted);font-size:12px}
.harness-db-compact-directory{display:none}
.harness-db-panel,.harness-db-query,.harness-db-query-result{display:grid;gap:16px;min-width:0}
.harness-db-heading,.harness-db-feedback,.harness-db-pagination{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px}
.harness-db-feedback{margin-bottom:16px}
.harness-db-panel .harness-db-feedback{margin-bottom:0}
.harness-db-actions{display:flex;flex-wrap:wrap;gap:8px}
.harness-platform .harness-db-actions button[aria-pressed=true]{border-color:var(--hep-border);background:var(--hep-primary-soft);color:var(--hep-link)}
.harness-db-filter{display:flex;flex-wrap:wrap;align-items:end;gap:8px}
.harness-db-filter label{max-width:100%;font-size:12px;color:var(--hep-muted)}
.harness-db-filter :is(select,input){min-height:max(40px,var(--hep-hit-target));font-size:14px;max-width:100%}
.harness-db-table{max-width:100%;border:1px solid var(--hep-border);border-radius:var(--hep-control-radius)}
.harness-db-table:focus-visible{outline:2px solid var(--hep-focus);outline-offset:3px}
.harness-platform .harness-db-table table{width:max-content;min-width:100%}
.harness-db-table thead{position:sticky;top:0;z-index:1}
.harness-platform .harness-db-table th{font-size:12px;max-width:360px;vertical-align:middle}
.harness-platform .harness-db-table td{max-width:360px;line-height:1.6;white-space:pre-wrap}
.harness-db-table tr:last-child td{border-bottom:0}
.harness-db-table summary{cursor:pointer;color:var(--hep-link)}
.harness-db-table details>div{margin-top:8px}
.harness-platform .harness-db-table th button{min-height:max(28px,var(--hep-hit-target));padding:0 4px;border:0;background:transparent;color:inherit;text-align:left;overflow-wrap:anywhere}
.harness-platform .harness-db-table th button:focus-visible{outline-offset:0}
.harness-db-pagination{font-size:12px;font-variant-numeric:tabular-nums}
.harness-db-pagination button{font-size:14px}
.harness-platform .harness-db-query textarea{width:100%;min-height:132px;resize:vertical;font:12px/1.7 ui-monospace,SFMono-Regular,Consolas,monospace;background:var(--hep-control-bg,var(--hep-surface-muted));tab-size:2}
.harness-db-sql-mode{display:flex;flex-wrap:wrap;gap:8px 16px;min-width:0;margin:0;padding:0;border:0}
.harness-db-query .harness-db-sql-mode label{display:flex;gap:8px;align-items:center}
.harness-db-uncertain{color:var(--hep-warning)}
.harness-db-query .harness-db-muted,.harness-db-query-result .harness-db-muted{font-size:12px}
@media(max-width:1100px){
  .harness-db-layout[data-with-directory=true]{grid-template-columns:minmax(0,1fr)}
  .harness-database-page .harness-db-directory{display:none}
  .harness-db-compact-directory{display:block}
  .harness-db-compact-directory .hep-search-select{display:block;width:100%}
}
@media(max-width:680px){
  .harness-database-page{padding:16px 12px 28px}
  .harness-database-page h1{font-size:22px}
  .harness-database-page .harness-card{padding:16px}
  .harness-db-filter label{flex:1 1 140px}
  .harness-platform .harness-db-table :is(td,th){max-width:min(360px,70vw)}
}
`
