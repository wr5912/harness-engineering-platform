# 文档解析工具

公开入口为 `@harness-engineering-platform/hep-document-parser/parse`。Node.js 24 直接加载源码，`parseDocument` 从同一包目录启动独立 Worker，提取 UTF-8 Markdown、TXT、PDF 和 DOCX 文字并返回源文件摘要。

管理助手和知识工具共用该入口。程序依赖准备流程从平台锁定依赖建立链接，PDF 字体与 CMap 从本地依赖读取。

[解析与 Worker 验收](../../../tests/platform/hep-document-parser/document-parser.test.mjs)覆盖冻结源入口、格式校验和取消。
