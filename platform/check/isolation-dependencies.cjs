const { resolve } = require('node:path')
module.exports = {
  forbidden: [{
    name: 'C-ISO-02',
    severity: 'error',
    comment: '必需的 Web 外壳通过服务分派访问可选模块，禁止加入可选模块的装载依赖。',
    from: { path: '^platform/plugin/src/index\\.ts$' },
    to: {
      path: '^platform/plugin/src/(modules/(assistant|business|evaluation|gateway|mcp-routes|model-projection|rpc)\\.ts|mcp/|business-control/(core|gateway|index|management)\\.ts|agents/|instances/|models/|assistant/|dashboard\\.ts$|evaluation/jobs\\.ts$)',
      reachable: true,
    },
  }],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: resolve(__dirname, '../plugin/tsconfig.json') },
  },
}
