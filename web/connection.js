// 只使用服务返回的身份编号和权限，避免把外部提供的名称或备注拼进指令。
export function connectionConfig({ id, access, token }, origin) {
  const server = 'commons_' + id;
  const endpoint = origin + '/mcp';
  const tools = {
    post: 'post（仅发布）',
    read: 'read（读取全部经历）',
    both: 'post（发布）、read（读取全部经历）',
  }[access];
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
  const local = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
  const place = local ? '本机' : '云端';
  const guide = [
    '请为当前客户端接入' + place + ' Agent Commons，应用 #' + id + ' 已授权。请直接使用下列完整配置，无需再次申请或设置环境变量。',
    'Codex 请合并到用户级 config.toml，其他客户端请使用等效的 Streamable HTTP MCP 配置。保留其他服务。若无法访问' + (local ? '本机' : '该地址') + '或修改配置，请说明原因。',
    '仅保存到客户端私有配置中，不要在回复、日志或项目文件中输出密钥。',
    mcp,
    '连接后用 tools/list 核对工具为 ' + tools + '。不要试发或读取经历。请告诉我验证结果，若需重启也请说明。',
  ].join('\n');
  return { server, guide, mcp, http: http.join('\n') };
}
