/**
 * 内联 SVG 图标（24 视框、线性描边、stroke=currentColor）。
 *
 * 主题是「控制」：图标取自控制系统里最常见的那些符号 ——
 * 闭环框图、机器人、阶跃响应、积分环节、方波、复位……
 */

const wrap = (body, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"
        style="display:block;flex:0 0 auto">${body}</svg>`;

export const ICONS = {
  /* --- 活动栏：全部取自控制系统的符号 --- */

  // 会话 = 闭环控制框图（被控对象 + 反馈回路）
  sessions: wrap(`
    <rect x="9.2" y="7.6" width="6.4" height="7" rx="1.6"/>
    <path d="M2.6 11.1h6.6"/>
    <path d="M15.6 11.1h5.8"/>
    <path d="M17.6 11.1v5.6H6.2v-5.6"/>
    <path d="M4.8 12.9L6.2 11.1l1.4 1.8"/>`),

  // 工程目录 = 机器人（群体机器人）
  projects: wrap(`
    <rect x="3.6" y="8.2" width="16.8" height="11.2" rx="3.2"/>
    <path d="M12 8.2V4.9"/>
    <circle cx="12" cy="3.7" r="1.25"/>
    <circle cx="9.1" cy="13" r="1.15"/>
    <circle cx="14.9" cy="13" r="1.15"/>
    <path d="M9.4 16.6h5.2"/>`),

  // 时间线 = 阶跃响应（阻尼振荡）
  timeline: wrap(`
    <path d="M2.6 19.6h18.8"/>
    <path d="M4 11.6h3.1"/>
    <path d="M7.1 11.6c1.25 0 1.55-4.9 3.05-4.9s1.75 4.9 3.2 4.9 1.55-2.6 2.95-2.6 1.35 1.6 2.6 1.6 1.2-1 2.1-1"/>`),

  // 关于 = 积分环节 ∫
  about: wrap(`
    <path d="M18.4 5.6c-1.4-.9-3.3-1.4-5.3-1.4-6 0-10.6 3.7-10.6 8.4s4.6 8.4 10.6 8.4c2 0 4-.5 5.3-1.4"/>`),

  // 供应商 = 多源切换（两个数据源 + 汇流）
  suppliers: wrap(`
    <rect x="2.8" y="4.4" width="7" height="6" rx="1.5"/>
    <rect x="2.8" y="13.6" width="7" height="6" rx="1.5"/>
    <circle cx="17" cy="12" r="3.2"/>
    <path d="M9.8 7.4h2.6a1.6 1.6 0 0 1 1.6 1.6v.4M9.8 16.6h2.6a1.6 1.6 0 0 0 1.6-1.6v-.4"/>`),

  // 用量 = 仪表（api 计量）
  usage: wrap(`
    <path d="M3.4 18.6a8.6 8.6 0 1 1 17.2 0"/>
    <path d="M12 18.6l4.2-6.2"/>
    <circle cx="12" cy="18.6" r="1.2" fill="currentColor" stroke="none"/>
    <path d="M6.6 13.4l1.5.9M12 8.6v1.7M17.4 13.4l-1.5.9"/>`),

  /* --- 动作 --- */

  // 新建会话 = 设定值（靶心 + 加号）
  plus: wrap(`
    <circle cx="12" cy="12" r="7.1"/>
    <path d="M12 8.6v6.8M8.6 12h6.8"/>`),

  // 打开目录 = 文件夹
  folder: wrap(`
    <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2a2 2 0 0 1 1.5.7l1 1.2a2 2 0 0 0 1.5.7h5.8A2.5 2.5 0 0 1 21 10v7.5A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5z"/>`),

  // 设置 = 齿轮
  settings: wrap(`
    <circle cx="12" cy="12" r="3"/>
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>`),

  // 独立窗口 = 分屏（两个视窗）
  external: wrap(`
    <rect x="2.8" y="4.6" width="8.2" height="14.8" rx="2"/>
    <rect x="13" y="4.6" width="8.2" height="14.8" rx="2"/>`),

  // 结束 = 方波（控制信号）
  stop: wrap(`<path d="M3.4 15.6h4.2V8.4h9v7.2h4"/>`),

  // 重启 = 复位
  restart: wrap(`
    <path d="M20 12a8 8 0 1 1-2.3-5.6"/>
    <path d="M20 4v5h-5"/>`),

  // 备注 = 便签
  note: wrap(`
    <path d="M5 4.5A1.5 1.5 0 0 1 6.5 3h11A1.5 1.5 0 0 1 19 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5z"/>
    <path d="M8.5 8h7M8.5 12h7M8.5 16h4"/>`),

  // 删除
  trash: wrap(`
    <path d="M3.6 6.4h16.8"/>
    <path d="M8.4 6.4V4.6A1.6 1.6 0 0 1 10 3h4a1.6 1.6 0 0 1 1.6 1.6v1.8"/>
    <path d="M5.8 6.4l.9 12.2A1.8 1.8 0 0 0 8.5 20.4h7a1.8 1.8 0 0 0 1.8-1.8l.9-12.2"/>
    <path d="M10.3 10.4v6M13.7 10.4v6"/>`),

  // 快捷启动：终端
  launch: wrap(`
    <rect x="2.6" y="4.2" width="18.8" height="15.6" rx="2.2"/>
    <path d="M7 10l2.6 2.6L7 15.2"/>
    <path d="M12.6 15.4h4.4"/>`),

  // 固定（图钉）
  pin: wrap(`
    <path d="M9.4 3.2h5.2l-.7 5.4 3.1 3.1H6.9l3.1-3.1z"/>
    <path d="M12 11.7V21"/>`),

  // 推送开关（铃铛）
  bell: wrap(`
    <path d="M18 8.8a6 6 0 1 0-12 0c0 5-2.2 6.4-2.2 6.4h16.4S18 13.8 18 8.8"/>
    <path d="M13.7 19a2 2 0 0 1-3.4 0"/>`),

  bellOff: wrap(`
    <path d="M8.7 4.3A6 6 0 0 1 18 8.8c0 1.9.3 3.3.7 4.3M15.9 15.2H3.8S6 13.8 6 8.8"/>
    <path d="M13.7 19a2 2 0 0 1-3.4 0"/>
    <path d="M3 3l18 18"/>`),

  chevron: wrap(`<path d="M9 6l6 6-6 6"/>`),
  search: wrap(`<circle cx="11" cy="11" r="6.4"/><path d="M20 20l-4.2-4.2"/>`),
  bolt: wrap(`<path d="M13 2L4.5 13.5H11l-1 8.5 8.5-11.5H12z"/>`),

  /* --- 品牌标记：闭环框图 --- */
  logo: `
    <svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect x="9.2" y="7.6" width="6.4" height="7" rx="1.6"/>
      <path d="M2.6 11.1h6.6"/>
      <path d="M15.6 11.1h5.8"/>
      <path d="M17.6 11.1v5.6H6.2v-5.6"/>
      <path d="M4.8 12.9L6.2 11.1l1.4 1.8"/>
    </svg>`,
};

export function icon(name, size) {
  const raw = ICONS[name];
  if (!raw) return '';
  if (!size) return raw;
  return raw.replace(/width="\d+"/, `width="${size}"`).replace(/height="\d+"/, `height="${size}"`);
}
