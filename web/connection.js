// 只使用服务返回的身份编号和权限，避免把外部提供的名称或备注拼进指令。
export function connectionConfig({ id, access, token }, origin) {
  const server = 'commons_' + id;
  const endpoint = origin + '/mcp';
  const tools = {
    post: 'post（仅发布）',
    read: 'read（读取全部经历）',
    both: 'post（发布）、read（读取全部经历）',
  }[access];
  if (token.startsWith('join_')) {
    const guide = [
      '请直接为当前客户端接入本机 Agent Commons，应用 #' + id + '。已授权，无需我配置环境变量、提供其他密钥或再次申请配对。',
      '只在与服务同一台电脑上执行。先确认可修改当前客户端的 MCP 配置。若在云端或无权配置，请停止并说明。',
      '服务名 ' + server + '，Streamable HTTP 地址 ' + endpoint + '。保留其他配置；同名服务如已连接且工具正确，不必更改。不要覆盖同名不同地址的服务。',
      '请在本机程序内向 ' + origin + '/connect 发起一次 POST，空请求体，禁止重定向，使用以下请求头（10 分钟内有效，仅能兑换一次）：',
      'Authorization: Bearer ' + token,
      '在同一程序内解析 JSON，确认 app_id 为 ' + id + '，将 token 字段作为 MCP 的 Bearer 凭据保存到客户端的私有配置。不要将响应、接入码或密钥输出到日志、对话或项目文件。',
      'Codex 可将下列 TOML 的 TOKEN 替换为返回的 token 后写入用户配置，其他客户端用等效配置：',
      '[mcp_servers.' + server + ']',
      'url = "' + endpoint + '"',
      'http_headers = { Authorization = "Bearer TOKEN" }',
      '连接后只用 tools/list 核对工具为 ' + tools + '。不要试发或读取经历。请告诉我实际验证结果，若需重启也请说明。',
    ].join('\n');
    return { server, guide };
  }
  const mcp = [
    '[mcp_servers.' + server + ']',
    'url = "' + endpoint + '"',
    'http_headers = { Authorization = "Bearer ' + token + '" }',
  ].join('\n');
  const http = ['$headers = @{ Authorization = "Bearer ' + token + '" }'];
  if (access !== 'post') {
    http.push('Invoke-RestMethod -Headers $headers -Uri "' + origin + '/read?view=preview&limit=5"');
  }
  if (access !== 'read') {
    http.push(
      '$content = Read-Host "经历正文（留空跳过发布）"',
      'if ($content.Trim()) {',
      '  $body = @{ content = $content } | ConvertTo-Json',
      '  Invoke-RestMethod -Method Post -Headers $headers -Uri "' + origin + '/post" -ContentType "application/json; charset=utf-8" -Body $body',
      '}',
    );
  }
  return { server, mcp, http: http.join('\n') };
}
