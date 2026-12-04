// /sap-xep: chia role theo nhóm (có role ngăn cách) và gom kênh vào category chuẩn
//   xem-truoc : xem kết quả, chưa thay đổi gì
//   chay      : áp dụng. Kênh giữ nguyên quyền riêng, không đổi tên
const {
  SlashCommandBuilder, ChannelType: CT, OverwriteType, PermissionFlagsBits: P,
  EmbedBuilder, AttachmentBuilder, MessageFlags
} = require('discord.js');
const cfg = require('./config');
const store = require('./store');
const { splitEmoji, cleanText } = require('./style');

const O = cfg.organize;
const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const REASON = 'Sắp xếp server';
const VOICE = new Set([CT.GuildVoice, CT.GuildStageVoice]);
const MOVABLE = new Set([CT.GuildText, CT.GuildAnnouncement, CT.GuildForum, CT.GuildMedia, CT.GuildVoice, CT.GuildStageVoice]);
const MOD_PERMS = [P.Administrator, P.ManageGuild, P.BanMembers, P.KickMembers, P.ModerateMembers, P.ManageMessages, P.ManageRoles];
let running = false;

const command = new SlashCommandBuilder()
  .setName('sap-xep')
  .setDescription('Sắp xếp role theo nhóm và gom kênh vào đúng khu')
  .setDefaultMemberPermissions(P.Administrator)
  .addSubcommand((s) => s.setName('xem-truoc').setDescription('Xem kết quả sắp xếp. Chưa thay đổi gì')
    .addStringOption((o) => o.setName('phan').setDescription('Sắp xếp phần nào').addChoices(
      { name: 'Role và kênh', value: 'all' }, { name: 'Chỉ role', value: 'role' }, { name: 'Chỉ kênh', value: 'kenh' })))
  .addSubcommand((s) => s.setName('chay').setDescription('Áp dụng sắp xếp')
    .addStringOption((o) => o.setName('phan').setDescription('Sắp xếp phần nào').addChoices(
      { name: 'Role và kênh', value: 'all' }, { name: 'Chỉ role', value: 'role' }, { name: 'Chỉ kênh', value: 'kenh' })))
  .toJSON();

// ============================================================
//  TIỆN ÍCH
// ============================================================
const deaccent = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
const plain = (name) => deaccent(cleanText(splitEmoji(name).rest)).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
const re = (pattern) => new RegExp(`\\b(?:${pattern})\\b`);

// Danh sách pattern → hàm trả về vị trí khớp đầu tiên (-1 nếu không khớp)
function ranker(patterns = []) {
  const list = patterns.map(re);
  return (text) => list.findIndex((r) => r.test(text));
}

const GROUPS = O.roleGroups.map((g) => ({ ...g, rank: ranker(g.ranks) }));
const GROUP = Object.fromEntries(GROUPS.map((g) => [g.key, g]));
const CATS = O.categories.filter((c) => c.key !== 'others').map((c) => ({ ...c, matchRe: re(c.match), rank: ranker(c.channels) }));
const PROTECTED = re(O.protectedCategories);
const separatorName = (g) => O.separator.replace('{label}', g.label);
const layout = () => (store.get().layout ||= { separators: {}, categories: {} });

// ============================================================
//  ROLE
// ============================================================
function permRank(role) {
  const p = role.permissions;
  if (p.has(P.Administrator)) return 2;
  if (p.has(P.ManageGuild) || p.has(P.ManageRoles)) return 2.5;
  if (p.has(P.BanMembers) || p.has(P.KickMembers)) return 4;
  if (p.has(P.ModerateMembers) || p.has(P.ManageMessages)) return 5;
  return null;
}

function classifyRole(role, guild) {
  if (role.tags?.premiumSubscriberRole) return { group: 'donate', rank: GROUP.donate.rank('booster') };
  if (role.managed) return { group: 'bot', rank: -1 };
  const text = plain(role.name);

  const staffRank = GROUP.staff.rank(text);
  const byPerm = permRank(role);
  if (staffRank >= 0 || byPerm !== null) {
    return { group: 'staff', rank: staffRank >= 0 ? staffRank : byPerm };
  }
  for (const key of ['faction', 'donate', 'player']) {
    const r = GROUP[key].rank(text);
    if (r >= 0) return { group: key, rank: r };
  }
  return { group: 'other', rank: -1 };
}

// Role ngăn cách kiểu cũ (━━━, ───, ═══…) không có quyền gì
const isOldSeparator = (role) => !role.permissions.bitfield && /^[\s━─═▬╾╼⎯┈┄—_=~•·.:]{2,}/u.test(role.name);

function planRoles(guild) {
  const data = layout();
  const me = guild.members.me;
  const top = me.roles.highest.position;
  const sepNames = new Map(GROUPS.map((g) => [separatorName(g), g.key]));

  const movable = [...guild.roles.cache.values()]
    .filter((r) => r.id !== guild.id && r.position < top);
  const locked = [...guild.roles.cache.values()].filter((r) => r.id !== guild.id && r.position >= top && r.id !== me.roles.highest.id);

  // Role ngăn cách đã có (theo id đã lưu hoặc trùng tên)
  const existingSep = {};
  for (const r of movable) {
    const key = Object.keys(data.separators).find((k) => data.separators[k] === r.id) ?? sepNames.get(r.name);
    if (key && !existingSep[key]) existingSep[key] = r;
  }
  const sepRoleIds = new Set(Object.values(existingSep).map((r) => r.id));

  const buckets = Object.fromEntries(GROUPS.map((g) => [g.key, []]));
  const oldSeparators = [];
  for (const r of movable) {
    if (sepRoleIds.has(r.id)) continue;
    if (isOldSeparator(r)) oldSeparators.push(r);
    const { group, rank } = classifyRole(r, guild);
    buckets[group].push({ role: r, rank: rank < 0 ? 999 : rank });
  }

  // Thứ tự cuối cùng, từ trên xuống
  const order = [];
  for (const g of GROUPS) {
    const items = buckets[g.key].sort((a, b) => (a.rank - b.rank) || (b.role.position - a.role.position));
    if (!items.length) continue;
    order.push({ separator: g.key, role: existingSep[g.key] ?? null, name: separatorName(g) });
    for (const it of items) order.push({ role: it.role, name: it.role.name, group: g.key });
  }
  // Role ngăn cách không còn nhóm nào thì để dưới cùng (sẽ bị xóa)
  const unusedSep = Object.entries(existingSep).filter(([k]) => !buckets[k].length).map(([, r]) => r);
  const staffIds = new Set(buckets.staff.map((it) => it.role.id));
  return { order, locked, oldSeparators, unusedSep, staffIds, top };
}

async function applyRoles(guild, plan, report) {
  const data = layout();
  for (const item of plan.order) {
    if (!item.separator) continue;
    if (!item.role) {
      item.role = await guild.roles.create({
        name: item.name, permissions: [], hoist: false, mentionable: false, colors: { primaryColor: 0 }, reason: REASON
      });
      report.created.push(`Role ${item.name}`);
    } else if (item.role.name !== item.name) {
      await item.role.edit({ name: item.name, reason: REASON });
    }
    data.separators[item.separator] = item.role.id;
  }
  for (const r of plan.unusedSep) {
    await r.delete(REASON).catch(() => {});
    for (const [k, id] of Object.entries(data.separators)) if (id === r.id) delete data.separators[k];
  }
  store.save();

  // Role mới tạo đẩy các role khác lên, nên lấy lại vị trí role bot rồi mới xếp
  await guild.roles.fetch();
  const top = guild.members.me.roles.highest.position;
  const positions = plan.order.map((item, idx) => ({ role: item.role.id, position: Math.max(1, top - 1 - idx) }));
  await guild.roles.setPositions(positions);
  report.roles = plan.order.length;
}

// ============================================================
//  KÊNH
// ============================================================
function canView(ow) {
  return ow.allow.has(P.ViewChannel);
}

// Kênh chỉ staff thấy: @everyone bị chặn xem và mọi role được xem đều là staff
function isStaffOnly(ch, staffIds) {
  const owc = ch.permissionOverwrites?.cache;
  if (!owc) return false;
  const everyone = owc.get(ch.guild.id);
  if (!everyone || !everyone.deny.has(P.ViewChannel)) return false;
  const viewers = [...owc.values()].filter((o) => o.type === OverwriteType.Role && o.id !== ch.guild.id && canView(o));
  return viewers.length > 0 && viewers.every((o) => staffIds.has(o.id));
}

function classifyChannel(ch, staffIds) {
  const text = plain(ch.name);
  const isVoice = VOICE.has(ch.type);
  const find = (key) => CATS.find((c) => c.key === key);

  if (!isVoice) {
    const log = find('log');
    const r = log && log.rank(text);
    if (r >= 0) return { cat: 'log', rank: r };
  }
  const staff = find('staff');
  if (staff && (isStaffOnly(ch, staffIds) || staff.rank(text) >= 0)) return { cat: 'staff', rank: Math.max(0, staff.rank(text)) };
  if (isVoice) return { cat: 'voice', rank: 999 };
  for (const key of ['info', 'event', 'community']) {
    const c = find(key);
    const r = c ? c.rank(text) : -1;
    if (r >= 0) return { cat: key, rank: r };
  }
  if (ch.type === CT.GuildAnnouncement) return { cat: 'info', rank: 999 };
  return null;
}

function planChannels(guild, staffIds) {
  const data = layout();
  const all = [...guild.channels.cache.values()].filter((c) => !c.isThread());
  const categories = all.filter((c) => c.type === CT.GuildCategory).sort((a, b) => a.rawPosition - b.rawPosition);
  const storeIds = store.get().channels;
  const protectedIds = new Set([storeIds.ticketCategory, storeIds.productCategory].filter(Boolean));
  for (const c of categories) if (PROTECTED.test(plain(c.name))) protectedIds.add(c.id);

  // Category chuẩn: id đã lưu → category đầu tiên khớp tên
  const std = {};
  const duplicates = new Map(); // id category trùng khu → key khu
  for (const c of CATS) {
    const saved = categories.find((x) => x.id === data.categories[c.key]);
    const matches = categories.filter((x) => !protectedIds.has(x.id) && c.matchRe.test(plain(x.name)));
    std[c.key] = saved ?? matches[0] ?? null;
    for (const m of matches) if (m.id !== std[c.key]?.id && !Object.values(std).some((s) => s?.id === m.id)) duplicates.set(m.id, c.key);
  }
  const stdIds = new Set(Object.values(std).filter(Boolean).map((c) => c.id));

  // Xếp từng kênh vào đâu
  const target = new Map(); // channel id → { cat: key | category id, rank }
  for (const ch of all) {
    if (!MOVABLE.has(ch.type)) continue;
    const parent = ch.parentId;
    if (parent && protectedIds.has(parent)) { target.set(ch.id, { cat: parent, rank: 999 }); continue; }
    if (ch.topic?.startsWith('uid:')) { target.set(ch.id, { cat: parent, rank: 999 }); continue; }

    const hit = classifyChannel(ch, staffIds);
    if (hit) { target.set(ch.id, hit); continue; }

    const parentStd = [...Object.entries(std)].find(([, c]) => c?.id === parent)?.[0];
    if (parentStd) target.set(ch.id, { cat: parentStd, rank: 999 });
    else if (parent && duplicates.has(parent)) target.set(ch.id, { cat: duplicates.get(parent), rank: 999 });
    else if (parent) target.set(ch.id, { cat: parent, rank: 999 });
    else target.set(ch.id, { cat: VOICE.has(ch.type) ? 'voice' : 'community', rank: 999 });
  }

  // Thứ tự category
  const others = categories.filter((c) => !stdIds.has(c.id) && !duplicates.has(c.id));
  const sections = [];
  for (const def of O.categories) {
    if (def.key === 'others') { for (const c of others) sections.push({ key: c.id, category: c, name: c.name }); continue; }
    sections.push({ key: def.key, category: std[def.key], name: def.name, def });
  }

  // Kênh trong từng category: text trước voice, rồi theo thứ tự từ khóa, rồi giữ thứ tự cũ
  for (const s of sections) {
    s.children = all
      .filter((ch) => target.get(ch.id)?.cat === s.key)
      .sort((a, b) => (VOICE.has(a.type) - VOICE.has(b.type))
        || (target.get(a.id).rank - target.get(b.id).rank)
        || (a.rawPosition - b.rawPosition));
  }
  const used = sections.filter((s) => s.children.length || s.category);
  // Category bị chuyển hết kênh ra ngoài thì xóa luôn cho gọn (category trùng khu cũng vậy)
  const keep = (c) => used.find((s) => s.category?.id === c.id)?.children.length;
  const emptied = categories.filter((c) => !protectedIds.has(c.id) && !stdIds.has(c.id) && !keep(c)
    && (duplicates.has(c.id) || all.some((ch) => ch.parentId === c.id)));
  const moved = used.reduce((n, s) => n + s.children.filter((ch) => ch.parentId !== (s.category?.id ?? null)).length, 0);
  return { sections: used.filter((s) => !emptied.includes(s.category)), emptied, moved };
}

async function applyChannels(guild, plan, staffIds, report) {
  const data = layout();
  for (const s of plan.sections) {
    if (s.category || !s.def) continue;
    const overwrites = s.def.private
      ? [{ id: guild.id, deny: [P.ViewChannel] }, ...[...staffIds].map((id) => ({ id, allow: [P.ViewChannel] }))]
      : [];
    s.category = await guild.channels.create({ name: s.def.name, type: CT.GuildCategory, permissionOverwrites: overwrites, reason: REASON });
    report.created.push(`Category ${s.def.name}`);
  }
  for (const s of plan.sections) {
    if (!s.def || !s.category) continue;
    data.categories[s.def.key] = s.category.id;
    if (s.category.name !== s.def.name) await s.category.edit({ name: s.def.name, reason: REASON }).catch(() => {});
  }
  store.save();

  // Discord chỉ cho đổi category từng kênh một, nên chuyển kênh trước,
  // giữ quyền riêng của kênh (lockPermissions: false)
  for (const s of plan.sections) {
    for (const ch of s.children) {
      if (ch.parentId === s.category.id) continue;
      await ch.setParent(s.category.id, { lockPermissions: false, reason: REASON });
    }
  }

  // Sau đó xếp thứ tự tất cả bằng một lệnh
  const positions = [];
  plan.sections.forEach((s, ci) => {
    positions.push({ channel: s.category.id, position: ci });
    s.children.forEach((ch, idx) => positions.push({ channel: ch.id, position: idx }));
  });
  await guild.channels.setPositions(positions);
  report.moved = plan.moved;

  // Xóa category đã trống
  await guild.channels.fetch();
  for (const c of plan.emptied) {
    if (guild.channels.cache.has(c.id) && !guild.channels.cache.some((x) => x.parentId === c.id)) {
      await c.delete(REASON).catch(() => {});
      report.removedCategories++;
    }
  }
}

// ============================================================
//  HIỂN THỊ
// ============================================================
function rolesText(plan) {
  return plan.order.map((it) => (it.separator ? `${it.name}${it.role ? '' : '  (mới)'}` : `   ${it.name}`)).join('\n');
}

function channelsText(plan) {
  return plan.sections.map((s) => {
    const name = s.def ? s.name : s.category.name;
    const note = !s.category ? '  (mới)' : s.def && s.category.name !== s.name ? `  (đổi tên từ ${s.category.name})` : '';
    const head = `${name}${note}`;
    const kids = s.children.map((ch) => `   ${VOICE.has(ch.type) ? '🔈' : '#'} ${ch.name}${ch.parentId !== (s.category?.id ?? null) ? '  ← chuyển vào' : ''}`);
    return [head, ...kids].join('\n');
  }).join('\n');
}

const block = (text, max = 1000) => {
  const body = text.length > max ? `${text.slice(0, max)}\n…` : text;
  return `\`\`\`\n${body || '—'}\n\`\`\``;
};

// ============================================================
//  ĐIỀU HƯỚNG
// ============================================================
async function handleCommand(i) {
  const sub = i.options.getSubcommand();
  const part = i.options.getString('phan') ?? 'all';
  const doRoles = part !== 'kenh';
  const doChannels = part !== 'role';
  const guild = i.guild;

  if (!guild.members.me.permissions.has(P.Administrator)) return i.reply({ content: 'Bot cần quyền Administrator.', ...EPHEMERAL });
  if (sub === 'chay' && running) return i.reply({ content: 'Đang sắp xếp, đợi xong đã.', ...EPHEMERAL });

  await i.deferReply(EPHEMERAL);
  await Promise.all([guild.roles.fetch(), guild.channels.fetch()]);
  const roles = planRoles(guild);
  const channels = doChannels ? planChannels(guild, roles.staffIds) : null;

  const warn = [];
  if (roles.locked.length) warn.push(`${roles.locked.length} role nằm trên role bot nên không xếp được. Kéo role bot lên trên cùng.`);
  if (roles.oldSeparators.length) warn.push(`Có ${roles.oldSeparators.length} role trông như role ngăn cách cũ (${roles.oldSeparators.slice(0, 3).map((r) => r.name).join(', ')}). Bot để chúng ở nhóm ᴏᴛʜᴇʀ, bạn xóa tay nếu không dùng.`);

  if (sub === 'xem-truoc') {
    const e = new EmbedBuilder().setColor(cfg.embedColor).setTitle('Xem trước sắp xếp').setFooter({ text: cfg.footer });
    if (doRoles) e.addFields({ name: `Role (${roles.order.length})`, value: block(rolesText(roles)) });
    if (channels) {
      e.addFields({ name: `Kênh: chuyển ${channels.moved} kênh`, value: block(channelsText(channels)) });
      if (channels.emptied.length) e.addFields({ name: 'Category trống sẽ bị xóa', value: channels.emptied.map((c) => `› ${c.name}`).join('\n').slice(0, 1024) });
    }
    if (warn.length) e.addFields({ name: 'Lưu ý', value: warn.map((w) => `› ${w}`).join('\n').slice(0, 1024) });
    e.setDescription('Kênh giữ nguyên tên và quyền riêng. Bấm `/sap-xep chay` để áp dụng. Bản đầy đủ nằm trong file đính kèm.');
    const full = [doRoles ? `ROLE\n${rolesText(roles)}` : '', channels ? `KÊNH\n${channelsText(channels)}` : ''].filter(Boolean).join('\n\n');
    const file = new AttachmentBuilder(Buffer.from(full, 'utf8'), { name: 'sap-xep.txt' });
    return i.editReply({ embeds: [e], files: [file] });
  }

  running = true;
  const report = { created: [], roles: 0, moved: 0, removedCategories: 0 };
  try {
    if (doRoles) await applyRoles(guild, roles, report);
    if (channels) await applyChannels(guild, channels, roles.staffIds, report);
    const lines = [
      doRoles ? `› Đã xếp **${report.roles}** role theo nhóm` : null,
      channels ? `› Đã chuyển **${report.moved}** kênh vào đúng khu` : null,
      report.created.length ? `› Tạo mới: ${report.created.join(', ')}` : null,
      report.removedCategories ? `› Xóa ${report.removedCategories} category đã trống` : null,
      ...warn.map((w) => `⚠️ ${w}`)
    ].filter(Boolean);
    await i.editReply(lines.join('\n') || 'Không có gì cần sắp xếp.');
  } catch (err) {
    console.error('[sap-xep]', err);
    await i.editReply(`Sắp xếp bị lỗi: ${err.message}\nPhần đã làm được vẫn giữ nguyên. Chạy lại \`/sap-xep chay\` để làm tiếp.`);
  } finally {
    running = false;
  }
}

module.exports = { command, handleCommand, planRoles, planChannels };
