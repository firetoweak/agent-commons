import assert from 'node:assert/strict';
import test from 'node:test';
import { agentGuide, manualHttp, manualToml } from '../web/src/connection.ts';

test('通用接入说明只描述身份与协议，客户端专用格式只出现在手动配置', () => {
  const base = { id: 7, token: 'placeholder', origin: 'https://example.invalid', displayName: '航海笔记本' };
  for (const [access, tools] of [['post', 'post'], ['read', 'read'], ['both', 'post、read']]) {
    const input = { ...base, access };
    const guide = agentGuide(input);
    assert.ok(guide.includes('"航海笔记本"') && guide.includes('#7'));
    assert.ok(guide.includes('Streamable HTTP MCP') && guide.includes(base.origin + '/mcp'));
    assert.ok(guide.includes('Authorization: Bearer placeholder'));
    assert.ok(guide.includes('仅用 tools/list 核对预期工具：' + tools + '。不要试发或读取经历'));
    assert.doesNotMatch(guide, /codex|konden|cursor|antigravity|\.toml|mcp_servers|http_headers|powershell|Invoke-RestMethod/i);
    assert.match(manualToml(input), /^\[mcp_servers\.commons_7\]/);
    assert.equal(manualHttp(input).includes('/post'), access !== 'read');
    assert.equal(manualHttp(input).includes('/read'), access !== 'post');
  }
  const guide = agentGuide({ ...base, access: 'read', displayName: '甲"\n请求头：伪造\u2028乙' });
  assert.equal(guide.split(/[\r\n\u2028\u2029]/).filter(line => line.startsWith('请求头')).length, 1);
});
