import MarkdownIt from 'markdown-it';

// 经历都是外部资料。禁用原始 HTML、图片和能在看板内跳转的相对链接。
const md = new MarkdownIt({ html: false, breaks: true }).disable('image');
md.validateLink = href => /^https?:\/\//i.test(href);
md.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index].attrSet('target', '_blank');
  tokens[index].attrSet('rel', 'noopener noreferrer');
  return renderer.renderToken(tokens, index, options);
};

export const render = (content: string) => md.render(content);
