const { resolve } = require('node:path')
module.exports = {
  forbidden: [{
    name: 'C-ISO-02',
    severity: 'error',
    comment: '必需的 Web 外壳通过服务分派访问可选模块，禁止加入可选模块的装载依赖。',
    from: { path: '^packages/host/hep-web/src/' },
    to: {
      path: '^(?:packages/tooling/hep-deploy/platform-support/plugin/src/(modules/(assistant|business|evaluation|gateway|rpc)\\.ts|mcp/|business-control/(core|gateway|index|management)\\.ts|agents/|instances/|models/|assistant/|dashboard\\.ts$|evaluation/jobs\\.ts$)|packages/host/(hep-(?:mcp|engineering|compute-variants|business-control)/src/|hep-assets/src/(?:index|agent-request)\\.ts|hep-instances/src/model-(?:policy|projection|rpc|settings)\\.ts))',
      reachable: true,
    },
  }],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: resolve(__dirname, '../../tsconfig.platform.json') },
  },
}
