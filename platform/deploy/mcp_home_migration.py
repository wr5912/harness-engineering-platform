"""显式升级使用的原生 MCP Profile 转换。"""

import re
from pathlib import Path
from urllib.parse import parse_qsl, quote, unquote, urlparse, urlsplit


class McpHomeMigrationError(ValueError):
    pass


def check_native_mcp_plugin_identity(profile, source, row, fields):
    import yaml

    target = profile / "node_modules/@harness-engineering-platform/harness-platform/lib/platform-mcp-manager.js"
    # DSH 使用 Node 的 pathToFileURL；包名中的 @ 保持原样。
    expected = "file://" + quote(str(target.absolute()), safe="/:@!$&'()*+,;=")
    field = fields.get("name")
    if field is None:
        raise McpHomeMigrationError("原生 MCP 插件缺少 name 身份；保留原配置并人工核对。")
    if not isinstance(field, yaml.ScalarNode) or field.tag != "tag:yaml.org,2002:str":
        raise McpHomeMigrationError("原生 MCP 插件 name 必须是字符串；保留原配置。")
    if field.value == expected:
        return
    suffix = "/profiles/harness-platform/node_modules/@harness-engineering-platform/harness-platform/lib/"
    uri = urlparse(field.value)
    previous = Path(unquote(uri.path))
    if (uri.scheme != "file" or uri.netloc or not previous.is_absolute()
            or previous.name not in ("mcp-manager.js", "platform-mcp-manager.js")
            or not str(previous).endswith(suffix + previous.name)):
        raise McpHomeMigrationError("原生 MCP 插件身份不属于已知平台 bundle；保留原配置，请核对其来源。")
    if previous.exists() and previous.resolve().parent != target.resolve().parent:
        raise McpHomeMigrationError("原生 MCP 插件引用另一份程序；保留原配置，请核对迁移来源。")
    start, end = field.start_mark.index, field.end_mark.index
    if not row.start_mark.index <= start < end <= row.end_mark.index or source[start:end].lstrip().startswith("&"):
        raise McpHomeMigrationError("原生 MCP 插件 name 使用共享 YAML 引用；保留原配置，请先改为独立字符串。")


def native_mcp_patch_row(source):
    """只构造旧 Patch 中的 MCP 节点；其他插件可能含 SafeLoader 不识别的 JS 标签。"""
    try:
        import yaml
    except ImportError:
        raise McpHomeMigrationError("迁移原生 MCP 配置需要 Python 依赖 PyYAML。") from None
    try:
        document = yaml.compose(source, Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        raise McpHomeMigrationError("原生 MCP Patch YAML 格式无效；保留原配置。") from None
    if document is None:
        return None
    if not isinstance(document, yaml.SequenceNode):
        raise McpHomeMigrationError("原生 MCP Patch 必须是 YAML 列表；保留原配置。")
    def validate_keys(node, visited):
        identity = id(node)
        if identity in visited:
            raise McpHomeMigrationError("原生 MCP 配置使用共享 YAML 引用；保留原配置并人工核对。")
        visited.add(identity)
        if isinstance(node, yaml.MappingNode):
            keys = set()
            for key, value in node.value:
                if not isinstance(key, yaml.ScalarNode) or key.value in keys:
                    raise McpHomeMigrationError("原生 MCP 配置含重复或非标量 YAML 键；保留原配置并人工核对。")
                keys.add(key.value)
                validate_keys(value, visited)
        elif isinstance(node, yaml.SequenceNode):
            for value in node.value:
                validate_keys(value, visited)

    matches = []
    for row in document.value:
        if not isinstance(row, yaml.MappingNode):
            continue
        identities = [value.value for key, value in row.value
                      if isinstance(key, yaml.ScalarNode) and key.value == "id" and isinstance(value, yaml.ScalarNode)]
        if "mcp-session-manager" in identities:
            validate_keys(row, set())
            fields = {key.value: value for key, value in row.value}
            matches.append((row, fields))
    if len(matches) > 1:
        raise McpHomeMigrationError("原生 MCP Patch 含多个 MCP 配置节点；保留原配置并人工核对。")
    return matches[0] if matches else None


def split_native_mcp_configuration(source, fields):
    try:
        import yaml
        loader = yaml.SafeLoader(source)
        config = loader.construct_object(fields["config"], deep=True) if "config" in fields else {}
        loader.dispose()
    except (yaml.YAMLError, KeyError, TypeError, ValueError):
        raise McpHomeMigrationError("原生 MCP 配置无法安全解析；保留原配置。") from None
    if not isinstance(config, dict) or not isinstance(config.get("servers", []), list) or not isinstance(config.get("groups", []), list):
        raise McpHomeMigrationError("原生 MCP 服务或分组格式无效；保留原配置。")
    if set(config) - {"servers", "groups", "sharedToken"}:
        raise McpHomeMigrationError("原生 MCP 配置包含未知字段；保留原配置并人工核对。")
    token = config.get("sharedToken", "")
    if not isinstance(token, str) or token and not re.fullmatch(r"[0-9a-f]{64}", token):
        raise McpHomeMigrationError("原生 MCP 分组凭据格式无效；保留原配置。")
    public = {"schemaVersion": 1, "servers": [], "groups": config.get("groups", [])}
    private = {"schemaVersion": 1, "sharedToken": token, "servers": {}}
    for server in config.get("servers", []):
        if not isinstance(server, dict) or not isinstance(server.get("id"), str) or not server["id"]:
            raise McpHomeMigrationError("原生 MCP 服务 ID 无效；保留原配置。")
        if set(server) - MCP_SERVER_FIELDS:
            raise McpHomeMigrationError("原生 MCP 服务包含未知字段；保留原配置并人工核对。")
        if "tools" in server and (not isinstance(server["tools"], dict)
                                  or set(server["tools"]) - {"mode", "names"}):
            raise McpHomeMigrationError("原生 MCP 工具策略包含未知字段；保留原配置并人工核对。")
        if not isinstance(server.get("enabled"), bool) or not isinstance(server.get("tools"), dict) \
                or server["tools"].get("mode") not in ("all", "selected") \
                or not isinstance(server["tools"].get("names"), list) \
                or any(not isinstance(name, str) for name in server["tools"]["names"]):
            raise McpHomeMigrationError("原生 MCP 服务缺少已生效的 enabled/tools 字段；保留原配置并人工核对。")
        identity = server["id"]
        if identity in private["servers"]:
            raise McpHomeMigrationError("原生 MCP 服务 ID 重复；保留原配置。")
        check_mcp_urls(server, "原生 MCP 服务")
        visible = {key: value for key, value in server.items() if key not in MCP_PRIVATE_FIELDS and key != "headers"}
        concealed = {key: server[key] for key in MCP_PRIVATE_FIELDS if key in server}
        if any(not isinstance(value, str) for value in concealed.values()):
            raise McpHomeMigrationError("原生 MCP 服务凭据格式无效；保留原配置。")
        if "headers" in server:
            if not isinstance(server["headers"], list):
                raise McpHomeMigrationError("原生 MCP Header 格式无效；保留原配置。")
            visible["headers"] = []
            concealed["headers"] = {}
            for header in server["headers"]:
                if not isinstance(header, dict) or set(header) != {"name", "value"} or not isinstance(header["name"], str) or not isinstance(header["value"], str):
                    raise McpHomeMigrationError("原生 MCP Header 格式无效；保留原配置。")
                if any(name.lower() == header["name"].lower() for name in concealed["headers"]):
                    raise McpHomeMigrationError("原生 MCP Header 重复；保留原配置。")
                visible["headers"].append({"name": header["name"]})
                concealed["headers"][header["name"]] = header["value"]
        public["servers"].append(visible)
        private["servers"][identity] = concealed
    for group in public["groups"]:
        if not isinstance(group, dict) or set(group) - {"id", "members"} or not isinstance(group.get("members"), list):
            raise McpHomeMigrationError("原生 MCP 分组包含未知字段；保留原配置并人工核对。")
        if any(not isinstance(member, dict) or set(member) - {"serverId", "names", "resourceUris", "resourceTemplates"}
               or not isinstance(member.get("names"), list)
               for member in group.get("members", [])):
            raise McpHomeMigrationError("原生 MCP 分组成员包含未知字段；保留原配置并人工核对。")
    return public, private


MCP_SERVER_FIELDS = {"id", "serverName", "description", "enabled", "specUrl", "apiKey", "authType",
                     "authHeader", "loginUrl", "loginUsername", "loginPassword", "loginTokenPath",
                     "url", "headers", "managementUrl", "tools"}
MCP_PRIVATE_FIELDS = ("apiKey", "loginUsername", "loginPassword")


def check_mcp_urls(server, label):
    for field in ("specUrl", "loginUrl", "url", "managementUrl"):
        address = server.get(field)
        if not address:
            continue
        if not isinstance(address, str):
            raise McpHomeMigrationError(f"{label}地址格式无效；保留原配置。")
        try:
            parsed = urlsplit(address)
        except ValueError:
            raise McpHomeMigrationError(f"{label}地址格式无效；保留原配置。") from None
        sensitive_query = any(re.search(r"(?:token|secret|password|passwd|api.?key|auth|signature|credential)", key, re.I)
                              for key, _ in parse_qsl(parsed.query, keep_blank_values=True))
        if parsed.username or parsed.password or sensitive_query:
            raise McpHomeMigrationError(f"{label}地址含凭据；保留原配置并移出 URL 凭据后再迁移。")


def mcp_row_removed(source, row):
    try:
        import yaml
    except ImportError:
        raise McpHomeMigrationError("迁移原生 MCP 配置需要 Python 依赖 PyYAML。") from None
    def deepest_end(node):
        if isinstance(node, yaml.MappingNode):
            return max([deepest_end(part) for pair in node.value for part in pair], default=node.end_mark.index)
        if isinstance(node, yaml.SequenceNode):
            return max([deepest_end(part) for part in node.value], default=node.end_mark.index)
        return node.end_mark.index
    start = source.rfind("\n", 0, row.start_mark.index) + 1
    if not re.match(r"[ \t]*-[ \t]+", source[start:row.start_mark.index]):
        raise McpHomeMigrationError("原生 MCP Patch 不是可独立迁移的 YAML 列表节点；保留原配置。")
    end = source.find("\n", deepest_end(row))
    end = len(source) if end < 0 else end + 1
    return source[:start] + source[end:]
