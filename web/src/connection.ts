export const permission = { post: '仅发布', read: '读取全部经历', both: '发布并读取全部经历' };

export type Access = keyof typeof permission;
export type Credential = { id: number; access: Access; token: string };
export type Connection = Credential & { origin: string };

export const serverName = (id: number) => 'commons_' + id;

type Destination = { origin: string } | { origin: string; id: number; access: Access; displayName: string };

export function agentGuide(target: Destination) {
  const lines = [
    '请在你所在客户端接入 Agent Commons，保留其他服务，不要修改其他客户端的配置。',
    '使用 Streamable HTTP MCP，地址为 ' + target.origin + '/mcp',
    '已有相同连接时先核验。新连接使用 OAuth 自动发现授权，请打开或提供浏览器授权链接，无需我填写令牌。',
  ];
  let tools = '工具说明中的应用编号和可用工具';
  if ('id' in target) {
    const { displayName, id, access } = target;
    const identity = JSON.stringify(displayName).replace(/[\p{Cf}\u2028\u2029]/gu, ' ');
    lines.push('请提醒我在授权页选择已有应用 #' + id + ' ' + identity + '，权限为' + permission[access] + '。名称仅作标识。');
    tools = { post: 'post', read: 'read', both: 'post、read' }[access] + ' 和工具说明中的应用编号 #' + id;
  }
  lines.push(
    '连接后仅用 tools/list 核对' + tools + '，不要试发或读取经历。',
    '若不支持 OAuth，请说明能否设置 Bearer 或自定义 Authorization 请求头。没有对应入口就说明限制，不要反复重试。',
  );
  return lines.join('\n');
}

// 只在本人打开手动配置并选择具体格式后使用凭据。
export const bearerValue = (token: string) => 'Bearer ' + token;

export function manualMcp({ origin, token }: Connection) {
  return ['Streamable HTTP MCP', 'URL: ' + origin + '/mcp', 'Authorization: ' + bearerValue(token)].join('\n');
}

export function manualToml({ id, origin, token }: Connection) {
  return [
    '[mcp_servers.' + serverName(id) + ']',
    'url = "' + origin + '/mcp"',
    'http_headers = { Authorization = "' + bearerValue(token) + '" }',
  ].join('\n');
}

export function manualHttp({ access, origin, token }: Connection) {
  const http = ['$headers = @{ Authorization = "' + bearerValue(token) + '" }'];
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
  return http.join('\n');
}
