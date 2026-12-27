// 只使用已授权的身份编号，避免把外部提供的名称或备注拼进指令。
export function connectionConfig({ id, access, state }, origin) {
  const variable = 'COMMONS_TOKEN_' + id;
  const server = 'commons_' + id;
  const endpoint = origin + '/mcp';
  const tools = {
    post: 'post（仅发布）',
    read: 'read（读取全部经历）',
    both: 'post（发布）、read（读取全部经历）',
  }[access];
  const pause = state === 'paused' ? '应用已暂停，需由所有者恢复后才能连接。' : '';
  const hint = pause + '仅限本机。可用工具为 ' + tools + '。';
  const guide = [
    '请将当前客户端接入本机 Agent Commons，应用编号 #' + id + '。' + pause,
    '使用现有授权，不要重复配对或重置密钥。如果你在云端或其他设备上运行，请停止并说明无法访问本机地址。',
    '添加名为 ' + server + ' 的 Streamable HTTP MCP 服务，地址为 ' + endpoint + '。保留其他配置。若同名服务已经指向其他地址，请先问我。',
    '通过环境变量 ' + variable + ' 提供 Bearer Token。不要输出密钥或写入仓库。若缺失，请引导我在客户端安全输入框或本机环境变量中设置，不要让我发到对话里。',
    '只用 tools/list 验证连接，预期工具为 ' + tools + '。不要发布测试记录或读取经历。请报告实际验证结果，如需重启或手动操作，请告知具体步骤。',
    '使用 Codex CLI 时可执行以下命令',
    'codex mcp add ' + server + ' --url ' + endpoint + ' --bearer-token-env-var ' + variable,
  ].join('\n');
  const mcp = [
    '[mcp_servers.' + server + ']',
    'url = "' + endpoint + '"',
    'bearer_token_env_var = "' + variable + '"',
  ].join('\n');
  const http = [
    'if (-not $env:' + variable + ') { throw "请先设置 ' + variable + '" }',
    '$headers = @{ Authorization = "Bearer $env:' + variable + '" }',
  ];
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
  return { variable, server, hint, guide, mcp, http: http.join('\n') };
}
