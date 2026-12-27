import { z } from 'zod';

export class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// C0、DEL 和 C1 覆盖 Unicode Cc，导出到 MCP 的 pattern 也可由非 JS 客户端解析。
const noControlCharacters = /^[^\u0000-\u001F\u007F-\u009F]+$/u;

export const application = z.strictObject({
  name: z.string().trim().min(1).max(60).regex(noControlCharacters),
});

export const access = z.enum(['post', 'read', 'both']);
export const decision = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('approve'), access, key: z.string().regex(/^ac_[\w-]{43}$/).optional() }),
  z.strictObject({ action: z.literal('edit'), access, alias: z.string().trim().max(60), note: z.string().trim().max(500) }),
  z.strictObject({ action: z.literal('rotate'), key: z.string().regex(/^ac_[\w-]{43}$/) }),
  z.strictObject({ action: z.enum(['pause', 'resume', 'revoke']) }),
]);

export const post = z.strictObject({
  title: z.string().trim().min(1).max(200).regex(noControlCharacters).optional().describe('可选的经历标题'),
  content: z.string().min(1).max(50000).regex(/\S/).refine(s => !s.includes('\0'))
    .describe('经历正文，保留原文。请勿发布密钥或未经授权的材料。'),
  period: z.strictObject({ from: z.iso.date(), to: z.iso.date() })
    .refine(p => p.from <= p.to, '经历开始日不能晚于结束日')
    .optional().describe('可选的经历起止日期，含首尾两日。补录时使用。'),
  idempotency_key: z.string().trim().min(1).max(128).optional()
    .describe('重试同一次发布时沿用相同的键和内容。另一条经历请换新键。'),
});

export const read = z.strictObject({
  id: z.int().positive().optional().describe('按记录 ID 读取一条经历'),
  view: z.enum(['preview', 'full']).default('full').describe('preview 只返回前 120 个字符及长度，full 读取全文'),
  query: z.string().trim().min(1).max(200).optional().describe('标题或正文中包含的字面文字'),
  author_id: z.int().positive().optional().describe('只读指定来源，使用记录中的 author_id'),
  by: z.enum(['published', 'occurred']).default('published')
    .describe('按发布日（UTC）或经历日期筛选。经历日期与查询区间相交即匹配，未填写时采用发布日。'),
  from: z.iso.date().optional().describe('包含此日及之后，格式 YYYY-MM-DD'),
  to: z.iso.date().optional().describe('包含此日及之前，格式 YYYY-MM-DD'),
  limit: z.int().min(1).max(100).default(20),
  before: z.int().positive().optional().describe('翻页时传入上一页的 next_before，其他筛选不变。next_before 为空表示已读完'),
}).refine(p => !p.from || !p.to || p.from <= p.to, '开始日不能晚于结束日');
