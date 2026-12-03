// /clone: sao chép server cũ sang server này
//   xem-truoc : xem tên cũ → tên mới, xuất file doi-ten.json để sửa tay
//   chay      : XÓA HẾT server này rồi sao chép role, kênh, quyền, emoji, sticker, cài đặt
//   tin-nhan  : sao chép tin nhắn của 1 kênh qua webhook (giữ tên + avatar người gửi)
const {
  SlashCommandBuilder, ChannelType: CT, OverwriteType, PermissionFlagsBits: P,
  EmbedBuilder, AttachmentBuilder, MessageFlags, MessageType, GuildPremiumTier
} = require('discord.js');
const cfg = require('./config');
const store = require('./store');
const { styleName } = require('./style');

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const CONFIRM_TEXT = 'XOA HET';
const REASON = 'Clone server';
let running = false;

const KIND = {
  [CT.GuildCategory]: 'category',
  [CT.GuildText]: 'text',
  [CT.GuildAnnouncement]: 'announcement',
  [CT.GuildForum]: 'forum',
  [CT.GuildMedia]: 'forum',
  [CT.GuildVoice]: 'voice',
  [CT.GuildStageVoice]: 'stage'
};
// Server mới chưa bật Community / chưa đủ boost thì hạ loại kênh
const FALLBACK = {
  [CT.GuildAnnouncement]: CT.GuildText,
  [CT.GuildStageVoice]: CT.GuildVoice,
  [CT.GuildMedia]: CT.GuildForum,
  [CT.GuildForum]: CT.GuildText
};
const VOICE_TYPES = new Set([CT.GuildVoice, CT.GuildStageVoice]);

// ============================================================
//  LỆNH
// ============================================================
const sourceOption = (o) => o.setName('nguon').setDescription('Server cũ (bot phải có mặt ở đó)').setRequired(true).setAutocomplete(true);
const keepOption = (o) => o.setName('giu_nguyen_ten').setDescription('True = giữ y hệt tên cũ, không đổi style');

const command = new SlashCommandBuilder()
  .setName('clone')
  .setDescription('Sao chép server cũ sang server này')
  .setDefaultMemberPermissions(P.Administrator)
  .addSubcommand((s) => s.setName('xem-truoc')
    .setDescription('Xem trước tên cũ → tên mới. Chưa thay đổi gì')
    .addStringOption(sourceOption)
    .addBooleanOption(keepOption))
  .addSubcommand((s) => s.setName('chay')
    .setDescription('XÓA HẾT server này rồi sao chép từ server cũ. Không hoàn tác được')
    .addStringOption(sourceOption)
    .addStringOption((o) => o.setName('xac_nhan').setDescription(`Gõ đúng: ${CONFIRM_TEXT}`).setRequired(true))
    .addAttachmentOption((o) => o.setName('doi_ten').setDescription('File doi-ten.json đã sửa (lấy từ /clone xem-truoc)'))
    .addBooleanOption(keepOption))
  .addSubcommand((s) => s.setName('tin-nhan')
    .setDescription('Sao chép tin nhắn của 1 kênh từ server cũ (chạy sau /clone chay)')
    .addStringOption((o) => o.setName('kenh').setDescription('Kênh ở server cũ').setRequired(true).setAutocomplete(true))
    .addIntegerOption((o) => o.setName('so_luong').setDescription('Số tin gần nhất cần chép (mặc định 100)').setMinValue(1).setMaxValue(1000)))
  .toJSON();

// ============================================================
//  TIỆN ÍCH
// ============================================================
const embed = (title) => new EmbedBuilder().setColor(cfg.embedColor).setTitle(title).setFooter({ text: cfg.footer }).setTimestamp();

async function resolveSource(i) {
  const id = i.options.getString('nguon');
  if (id === i.guildId) return { error: 'Server nguồn phải khác server này.' };
  const source = i.client.guilds.cache.get(id);
  if (!source) return { error: 'Bot chưa có mặt ở server cũ. Mời bot vào server cũ trước.' };
  const member = await source.members.fetch(i.user.id).catch(() => null);
  if (!member || !member.permissions.has(P.Administrator)) {
    return { error: 'Bạn phải có quyền Administrator ở server cũ mới được sao chép.' };
  }
  return { source };
}

function kindOf(type) {
  return KIND[type];
}

// Tên mới: ưu tiên file doi-ten.json → giữ nguyên → đổi style
function pickName(ctx, group, kind, id, oldName) {
  const manual = ctx.renames?.[group]?.[id]?.moi;
  if (typeof manual === 'string' && manual.trim()) return manual.trim().slice(0, 100);
  if (ctx.keepNames) return oldName;
  return styleName(kind, oldName);
}

function sourceRoles(source) {
  return [...source.roles.cache.values()]
    .filter((r) => r.id !== source.id && !r.managed)
    .sort((a, b) => b.position - a.position);
}

// Category theo thứ tự, mỗi category kèm kênh con (text trước, voice sau, đúng như Discord hiển thị)
function sourceLayout(source) {
  const all = [...source.channels.cache.values()].filter((c) => !c.isThread() && KIND[c.type]);
  const order = (a, b) => (VOICE_TYPES.has(a.type) - VOICE_TYPES.has(b.type)) || (a.rawPosition - b.rawPosition);
  const categories = all.filter((c) => c.type === CT.GuildCategory).sort((a, b) => a.rawPosition - b.rawPosition);
  const childrenOf = (pid) => all.filter((c) => c.type !== CT.GuildCategory && (c.parentId ?? null) === pid).sort(order);
  return {
    loose: childrenOf(null),
    categories: categories.map((cat) => ({ cat, children: childrenOf(cat.id) })),
    count: all.length
  };
}

function mapOverwrites(ch, ctx) {
  const out = [];
  for (const ow of ch.permissionOverwrites.cache.values()) {
    const allow = ow.allow.bitfield;
    const deny = ow.deny.bitfield;
    if (ow.type === OverwriteType.Role) {
      const id = ctx.roleMap.get(ow.id);
      if (!id) { ctx.stats.skippedBotRoleOverwrites++; continue; }
      out.push({ id, allow, deny, type: OverwriteType.Role });
    } else {
      if (!ctx.memberIds.has(ow.id)) { ctx.stats.skippedMemberOverwrites++; continue; }
      out.push({ id: ow.id, allow, deny, type: OverwriteType.Member });
    }
  }
  return out;
}

// Tag forum: emoji riêng của server được gắn lại sau khi copy xong emoji
function mapTagEmoji(emoji, ctx) {
  if (!emoji) return null;
  if (!emoji.id) return emoji.name ? { id: null, name: emoji.name } : null;
  const id = ctx.emojiMap.get(emoji.id);
  return id ? { id, name: null } : null;
}

function channelOptions(ch, type, ctx, name, parent, overwrites) {
  const o = { name, type, parent: parent ?? null, permissionOverwrites: overwrites, reason: REASON };
  if (type === CT.GuildCategory) return o;

  o.nsfw = Boolean(ch.nsfw);
  if (ch.topic && type !== CT.GuildVoice && type !== CT.GuildStageVoice) o.topic = ch.topic.slice(0, type === CT.GuildForum || type === CT.GuildMedia ? 4096 : 1024);
  if (ch.defaultAutoArchiveDuration && !VOICE_TYPES.has(type)) o.defaultAutoArchiveDuration = ch.defaultAutoArchiveDuration;
  if (type !== CT.GuildAnnouncement && type !== CT.GuildStageVoice && ch.rateLimitPerUser) o.rateLimitPerUser = ch.rateLimitPerUser;

  if (VOICE_TYPES.has(type)) {
    o.bitrate = Math.min(ch.bitrate || 64000, ctx.target.maximumBitrate);
    if (ch.userLimit) o.userLimit = ch.userLimit;
    if (ch.rtcRegion) o.rtcRegion = ch.rtcRegion;
    if (type === CT.GuildVoice && ch.videoQualityMode) o.videoQualityMode = ch.videoQualityMode;
  }

  if (type === CT.GuildForum || type === CT.GuildMedia) {
    if (ch.availableTags?.length) {
      o.availableTags = ch.availableTags.slice(0, 20).map((t) => ({ name: t.name, moderated: t.moderated, emoji: mapTagEmoji(t.emoji, ctx) }));
    }
    const reaction = mapTagEmoji(ch.defaultReactionEmoji, ctx);
    if (reaction) o.defaultReactionEmoji = reaction;
    if (ch.defaultSortOrder != null) o.defaultSortOrder = ch.defaultSortOrder;
    if (type === CT.GuildForum && ch.defaultForumLayout != null) o.defaultForumLayout = ch.defaultForumLayout;
    if (ch.defaultThreadRateLimitPerUser) o.defaultThreadRateLimitPerUser = ch.defaultThreadRateLimitPerUser;
  }
  return o;
}

async function createChannel(ch, parentId, ctx) {
  const kind = kindOf(ch.type);
  const name = pickName(ctx, 'kenh', kind, ch.id, ch.name);
  const overwrites = mapOverwrites(ch, ctx);

  let type = ch.type;
  for (;;) {
    try {
      const created = await ctx.target.channels.create(channelOptions(ch, type, ctx, name, parentId, overwrites));
      if (type !== ch.type) ctx.downgraded.push({ src: ch, created });
      ctx.chMap.set(ch.id, created.id);
      return created;
    } catch (err) {
      if (FALLBACK[type] === undefined) {
        ctx.warn.push(`Không tạo được kênh ${ch.name}: ${err.message}`);
        return null;
      }
      type = FALLBACK[type];
    }
  }
}

function uploadLimit(guild) {
  if (guild.premiumTier >= GuildPremiumTier.Tier3) return 100 * 1024 * 1024;
  if (guild.premiumTier >= GuildPremiumTier.Tier2) return 50 * 1024 * 1024;
  return 10 * 1024 * 1024;
}

async function readRenameFile(att) {
  if (!att) return null;
  if (att.size > 1024 * 1024) throw new Error('File doi-ten.json quá lớn.');
  const res = await fetch(att.url);
  const json = await res.json().catch(() => null);
  if (!json || typeof json !== 'object' || (!json.role && !json.kenh)) throw new Error('File doi-ten.json không đúng định dạng.');
  return json;
}

// ============================================================
//  XEM TRƯỚC
// ============================================================
async function preview(i) {
  const { source, error } = await resolveSource(i);
  if (error) return i.reply({ content: error, ...EPHEMERAL });
  await i.deferReply(EPHEMERAL);

  await Promise.all([source.roles.fetch(), source.channels.fetch(), source.emojis.fetch()]);
  const memberIds = new Set((await i.guild.members.fetch()).keys());
  const ctx = { keepNames: i.options.getBoolean('giu_nguyen_ten') === true, renames: null };

  const roles = sourceRoles(source);
  const layout = sourceLayout(source);
  const file = { _huong_dan: 'Sửa giá trị "moi" theo ý bạn, giữ nguyên mã số. Gửi file này vào /clone chay ở mục doi_ten.', role: {}, kenh: {} };

  for (const r of roles) file.role[r.id] = { cu: r.name, moi: pickName(ctx, 'role', 'role', r.id, r.name) };
  const addCh = (c) => { file.kenh[c.id] = { cu: c.name, moi: pickName(ctx, 'kenh', kindOf(c.type), c.id, c.name) }; };
  layout.loose.forEach(addCh);
  for (const { cat, children } of layout.categories) { addCh(cat); children.forEach(addCh); }

  // Cảnh báo trước khi chạy
  const warn = [];
  let memberOw = 0;
  let botRoleOw = 0;
  const copied = new Set(roles.map((r) => r.id).concat(source.id));
  for (const c of source.channels.cache.values()) {
    for (const ow of c.permissionOverwrites?.cache.values() ?? []) {
      if (ow.type === OverwriteType.Member && !memberIds.has(ow.id)) memberOw++;
      if (ow.type === OverwriteType.Role && !copied.has(ow.id)) botRoleOw++;
    }
  }
  const t = i.guild;
  if (memberOw) warn.push(`${memberOw} quyền riêng cho từng người sẽ bị bỏ, vì người đó chưa vào server này.`);
  if (botRoleOw) warn.push(`${botRoleOw} quyền gắn với role của bot khác sẽ bị bỏ. Mời lại các bot đó rồi chỉnh tay.`);
  if (source.features.includes('COMMUNITY') && !t.features.includes('COMMUNITY')) {
    warn.push('Server cũ bật Community, server này chưa. Bot sẽ thử bật Community; nếu không được, kênh thông báo/stage sẽ thành kênh thường.');
  }
  if (roles.some((r) => r.icon || r.unicodeEmoji) && !t.features.includes('ROLE_ICONS')) warn.push('Server này chưa đủ boost cấp 2 nên không copy được icon role.');
  if (source.banner && !t.features.includes('BANNER')) warn.push('Server này chưa đủ boost cấp 2 nên không copy được banner.');
  const slots = [50, 100, 150, 250][t.premiumTier] ?? 50;
  if (source.emojis.cache.size > slots * 2) warn.push(`Server cũ có ${source.emojis.cache.size} emoji, server này chỉ chứa được khoảng ${slots} tĩnh + ${slots} động.`);

  const sample = (obj) => Object.values(obj).slice(0, 12).map((x) => `\`${x.cu}\` → **${x.moi}**`).join('\n') || '—';
  const e = embed(`Xem trước: ${source.name} → ${t.name}`)
    .setDescription([
      `Role: **${roles.length}** · Kênh: **${layout.count}** · Emoji: **${source.emojis.cache.size}**`,
      '',
      `Khi chạy \`/clone chay\`, **toàn bộ** role, kênh, emoji, sticker hiện có ở **${t.name}** sẽ bị xóa.`
    ].join('\n'))
    .addFields(
      { name: 'Role (12 dòng đầu)', value: sample(file.role).slice(0, 1024) },
      { name: 'Kênh (12 dòng đầu)', value: sample(file.kenh).slice(0, 1024) }
    );
  if (warn.length) e.addFields({ name: 'Lưu ý', value: warn.map((w) => `› ${w}`).join('\n').slice(0, 1024) });

  const att = new AttachmentBuilder(Buffer.from(JSON.stringify(file, null, 2), 'utf8'), { name: 'doi-ten.json' });
  await i.editReply({ embeds: [e], files: [att] });
}

// ============================================================
//  CHẠY CLONE
// ============================================================
async function run(i) {
  if (i.user.id !== i.guild.ownerId) return i.reply({ content: 'Chỉ chủ server này mới được chạy lệnh xóa và sao chép.', ...EPHEMERAL });
  if (i.options.getString('xac_nhan') !== CONFIRM_TEXT) return i.reply({ content: `Đã hủy. Phải gõ đúng \`${CONFIRM_TEXT}\` để xác nhận.`, ...EPHEMERAL });
  if (!i.guild.members.me.permissions.has(P.Administrator)) return i.reply({ content: 'Bot cần quyền Administrator ở server này.', ...EPHEMERAL });
  if (running) return i.reply({ content: 'Đang có một lần sao chép chạy, đợi xong đã.', ...EPHEMERAL });

  const { source, error } = await resolveSource(i);
  if (error) return i.reply({ content: error, ...EPHEMERAL });

  let renames;
  try {
    renames = await readRenameFile(i.options.getAttachment('doi_ten'));
  } catch (err) {
    return i.reply({ content: err.message, ...EPHEMERAL });
  }

  running = true;
  await i.deferReply(EPHEMERAL);
  const started = Date.now();
  let lastUpdate = 0;
  const progress = async (text, force = false) => {
    if (!force && Date.now() - lastUpdate < 3000) return;
    lastUpdate = Date.now();
    await i.editReply(`⏳ ${text}`).catch(() => {});
  };

  const target = i.guild;
  const ctx = {
    source, target, renames,
    keepNames: i.options.getBoolean('giu_nguyen_ten') === true,
    roleMap: new Map([[source.id, target.id]]),
    chMap: new Map(),
    emojiMap: new Map(),
    memberIds: new Set(),
    downgraded: [],
    warn: [],
    stats: {
      roles: 0, channels: 0, emojis: 0, stickers: 0,
      emojiFail: 0, stickerFail: 0,
      skippedMemberOverwrites: 0, skippedBotRoleOverwrites: 0
    }
  };

  try {
    await progress('Đang đọc server cũ…', true);
    await Promise.all([source.roles.fetch(), source.channels.fetch(), target.roles.fetch(), target.channels.fetch()]);
    const srcEmojis = await source.emojis.fetch();
    const srcStickers = await source.stickers.fetch().catch(() => null);
    ctx.memberIds = new Set((await target.members.fetch()).keys());

    // ---------- 1. Xóa server này ----------
    // Giữ kênh đang gõ lệnh tới cuối, và các kênh Community bắt buộc (Discord không cho xóa)
    const required = new Set([target.rulesChannelId, target.publicUpdatesChannelId, target.safetyAlertsChannelId].filter(Boolean));
    const keepUntilEnd = new Set([i.channelId, ...required]);

    await progress('Đang xóa kênh cũ của server này…', true);
    for (const ch of [...target.channels.cache.values()]) {
      if (ch.isThread() || keepUntilEnd.has(ch.id)) continue;
      await ch.delete(REASON).catch((err) => ctx.warn.push(`Không xóa được kênh ${ch.name}: ${err.message}`));
    }

    await progress('Đang xóa role cũ của server này…', true);
    let lockedRoles = 0;
    for (const role of [...target.roles.cache.values()]) {
      if (role.id === target.id || role.managed) continue;
      if (!role.editable) { lockedRoles++; continue; }
      await role.delete(REASON).catch(() => { lockedRoles++; });
    }
    if (lockedRoles) ctx.warn.push(`${lockedRoles} role nằm trên role của bot nên không xóa được. Kéo role bot lên trên cùng nếu muốn xóa.`);

    await progress('Đang xóa emoji và sticker cũ…', true);
    for (const em of (await target.emojis.fetch()).values()) await em.delete(REASON).catch(() => {});
    for (const st of (await target.stickers.fetch().catch(() => new Map())).values()) await st.delete(REASON).catch(() => {});

    // ---------- 2. Role ----------
    // Tạo từ cao xuống thấp: role mới luôn nằm dưới cùng, nên thứ tự cuối cùng khớp server cũ
    const roles = sourceRoles(source);
    const roleIcons = target.features.includes('ROLE_ICONS');
    for (const r of roles) {
      await progress(`Đang tạo role ${ctx.stats.roles + 1}/${roles.length}…`);
      const base = {
        name: pickName(ctx, 'role', 'role', r.id, r.name),
        hoist: r.hoist,
        mentionable: r.mentionable,
        permissions: r.permissions.bitfield,
        reason: REASON
      };
      const colors = r.colors ?? { primaryColor: r.color };
      let created;
      try {
        created = await target.roles.create({ ...base, colors });
      } catch {
        // Màu gradient cần tính năng boost, lỗi thì chỉ lấy màu chính
        created = await target.roles.create({ ...base, colors: { primaryColor: colors.primaryColor ?? 0 } });
      }
      ctx.roleMap.set(r.id, created.id);
      ctx.stats.roles++;

      if (roleIcons && (r.icon || r.unicodeEmoji)) {
        await created.edit({
          icon: r.icon ? r.iconURL({ extension: 'png', size: 256 }) : null,
          unicodeEmoji: r.unicodeEmoji ?? null
        }).catch(() => ctx.warn.push(`Không copy được icon role ${r.name}.`));
      }
    }
    await target.roles.everyone.setPermissions(source.roles.everyone.permissions, REASON)
      .catch(() => ctx.warn.push('Không copy được quyền @everyone.'));

    // ---------- 3. Kênh ----------
    const layout = sourceLayout(source);
    const step = async () => { ctx.stats.channels++; await progress(`Đang tạo kênh ${ctx.stats.channels}/${layout.count}…`); };
    for (const ch of layout.loose) { await createChannel(ch, null, ctx); await step(); }
    for (const { cat, children } of layout.categories) {
      const created = await createChannel(cat, null, ctx);
      await step();
      for (const ch of children) { await createChannel(ch, created?.id ?? null, ctx); await step(); }
    }

    // ---------- 4. Cài đặt server ----------
    await progress('Đang copy cài đặt server…', true);
    const mapCh = (id) => (id ? ctx.chMap.get(id) ?? null : null);
    await target.edit({
      name: source.name,
      verificationLevel: source.verificationLevel,
      explicitContentFilter: source.explicitContentFilter,
      defaultMessageNotifications: source.defaultMessageNotifications,
      afkTimeout: source.afkTimeout,
      afkChannel: mapCh(source.afkChannelId),
      systemChannel: mapCh(source.systemChannelId),
      systemChannelFlags: source.systemChannelFlags,
      preferredLocale: source.preferredLocale,
      reason: REASON
    }).catch((err) => ctx.warn.push(`Một số cài đặt server không copy được: ${err.message}`));

    if (source.icon) {
      await target.setIcon(source.iconURL({ size: 1024, extension: 'png', forceStatic: !target.features.includes('ANIMATED_ICON') }), REASON)
        .catch(() => ctx.warn.push('Không copy được icon server.'));
    }
    if (source.banner && target.features.includes('BANNER')) {
      await target.setBanner(source.bannerURL({ size: 1024, extension: 'png' }), REASON).catch(() => ctx.warn.push('Không copy được banner.'));
    }
    if (source.splash && target.features.includes('INVITE_SPLASH')) {
      await target.setSplash(source.splashURL({ size: 1024, extension: 'png' }), REASON).catch(() => {});
    }

    // ---------- 5. Community ----------
    await syncCommunity(ctx, required);

    // ---------- 6. Emoji, sticker ----------
    // Để cuối vì Discord giới hạn tốc độ tải emoji, có thể phải chờ
    const emojiList = [...srcEmojis.values()].filter((e) => e.available !== false);
    for (const em of emojiList) {
      await progress(`Đang copy emoji ${ctx.stats.emojis + ctx.stats.emojiFail + 1}/${emojiList.length}…`);
      try {
        const created = await target.emojis.create({
          attachment: em.imageURL({ extension: em.animated ? 'gif' : 'png', size: 128 }),
          name: em.name,
          roles: em.roles.cache.map((r) => ctx.roleMap.get(r.id)).filter(Boolean),
          reason: REASON
        });
        ctx.emojiMap.set(em.id, created.id);
        ctx.stats.emojis++;
      } catch {
        ctx.stats.emojiFail++;
      }
    }
    for (const st of srcStickers?.values() ?? []) {
      if (st.format === 3) { ctx.stats.stickerFail++; continue; } // Sticker Lottie không tải lên được
      try {
        await target.stickers.create({ file: st.url, name: st.name, tags: st.tags || '⭐', description: st.description || '', reason: REASON });
        ctx.stats.stickers++;
      } catch {
        ctx.stats.stickerFail++;
      }
    }

    // Gắn lại emoji riêng cho tag forum
    for (const ch of source.channels.cache.values()) {
      if (ch.type !== CT.GuildForum && ch.type !== CT.GuildMedia) continue;
      const hasCustom = ch.availableTags?.some((t) => t.emoji?.id) || ch.defaultReactionEmoji?.id;
      const created = target.channels.cache.get(ctx.chMap.get(ch.id));
      if (!hasCustom || !created || (created.type !== CT.GuildForum && created.type !== CT.GuildMedia)) continue;
      await created.edit({
        availableTags: ch.availableTags.slice(0, 20).map((t, idx) => ({
          id: created.availableTags[idx]?.id, name: t.name, moderated: t.moderated, emoji: mapTagEmoji(t.emoji, ctx)
        })),
        defaultReactionEmoji: mapTagEmoji(ch.defaultReactionEmoji, ctx)
      }).catch(() => {});
    }

    // ---------- 7. Lưu ánh xạ ----------
    remapStore(ctx);

    const minutes = Math.max(1, Math.round((Date.now() - started) / 60000));
    const s = ctx.stats;
    const lines = [
      `Đã sao chép **${source.name}** sang **${target.name}** trong khoảng ${minutes} phút.`,
      '',
      `› Role: **${s.roles}**`,
      `› Kênh: **${ctx.chMap.size}**`,
      `› Emoji: **${s.emojis}**${s.emojiFail ? ` (lỗi ${s.emojiFail}, thường do hết chỗ)` : ''}`,
      `› Sticker: **${s.stickers}**${s.stickerFail ? ` (lỗi ${s.stickerFail})` : ''}`
    ];
    if (s.skippedMemberOverwrites) lines.push(`› Bỏ ${s.skippedMemberOverwrites} quyền riêng của người chưa vào server này`);
    if (s.skippedBotRoleOverwrites) lines.push(`› Bỏ ${s.skippedBotRoleOverwrites} quyền gắn với role bot khác`);
    if (ctx.downgraded.length) lines.push(`› ${ctx.downgraded.length} kênh bị hạ loại (thông báo → thường, stage → voice)`);
    if (ctx.warn.length) lines.push('', '**Lưu ý**', ...ctx.warn.slice(0, 10).map((w) => `› ${w}`));
    lines.push('', 'Muốn chép tin nhắn của kênh nào thì dùng `/clone tin-nhan`.');

    const report = embed('Sao chép xong').setDescription(lines.join('\n').slice(0, 4000));
    await i.user.send({ embeds: [report] }).catch(() => {});
    await i.editReply({ content: 'Xong. Kênh này sẽ tự xóa sau 60 giây. Báo cáo đã gửi vào tin nhắn riêng của bạn.', embeds: [report] }).catch(() => {});

    if (!ctx.chMap.has(i.channelId)) {
      setTimeout(() => i.channel?.delete(REASON).catch(() => {}), 60_000);
    }
  } catch (err) {
    console.error('[clone]', err);
    const msg = `Sao chép bị dừng giữa chừng: ${err.message}\nChạy lại \`/clone chay\` để làm lại từ đầu.`;
    await i.editReply(msg).catch(() => {});
    await i.user.send(msg).catch(() => {});
  } finally {
    running = false;
  }
}

// Bật/tắt Community cho khớp server cũ, rồi dọn các kênh bắt buộc cũ
async function syncCommunity(ctx, oldRequired) {
  const { source, target } = ctx;
  const srcCommunity = source.features.includes('COMMUNITY');
  const rules = ctx.chMap.get(source.rulesChannelId);
  const updates = ctx.chMap.get(source.publicUpdatesChannelId);

  if (srcCommunity && rules && updates) {
    try {
      await target.edit({
        features: [...new Set([...target.features, 'COMMUNITY'])],
        rulesChannel: rules,
        publicUpdatesChannel: updates,
        safetyAlertsChannel: ctx.chMap.get(source.safetyAlertsChannelId) ?? undefined,
        description: source.description ?? undefined,
        reason: REASON
      });
      // Bật được Community thì trả kênh thông báo về đúng loại
      for (const { src, created } of ctx.downgraded) {
        if (src.type === CT.GuildAnnouncement && created.type === CT.GuildText) {
          await created.setType(CT.GuildAnnouncement, REASON).then(() => {
            ctx.downgraded = ctx.downgraded.filter((d) => d.created.id !== created.id);
          }).catch(() => {});
        }
      }
    } catch (err) {
      ctx.warn.push(`Không bật được Community: ${err.message}`);
    }
  } else if (!srcCommunity && target.features.includes('COMMUNITY')) {
    await target.edit({ features: target.features.filter((f) => f !== 'COMMUNITY'), reason: REASON })
      .catch(() => ctx.warn.push('Không tắt được Community của server này.'));
  }

  for (const id of oldRequired) {
    const ch = target.channels.cache.get(id);
    if (ch) await ch.delete(REASON).catch(() => ctx.warn.push(`Kênh ${ch.name} là kênh bắt buộc của Community nên chưa xóa được.`));
  }
}

// Đổi id trong store.json sang id mới để /setup, sản phẩm, ticket tiếp tục chạy
function remapStore(ctx) {
  const d = store.get();
  const r = (id) => ctx.roleMap.get(id);
  const c = (id) => ctx.chMap.get(id);
  for (const k of Object.keys(d.roles)) { const id = r(d.roles[k]); if (id) d.roles[k] = id; else delete d.roles[k]; }
  for (const k of Object.keys(d.channels)) { const id = c(d.channels[k]); if (id) d.channels[k] = id; else delete d.channels[k]; }
  for (const p of Object.values(d.products)) {
    p.roleId = r(p.roleId) ?? null;
    p.channelId = c(p.channelId) ?? null;
  }
  d.clone = {
    sourceId: ctx.source.id,
    at: Date.now(),
    roles: Object.fromEntries(ctx.roleMap),
    channels: Object.fromEntries(ctx.chMap),
    emojis: Object.fromEntries(ctx.emojiMap)
  };
  store.save();
}

// ============================================================
//  TIN NHẮN
// ============================================================
function rewriteMentions(text, map) {
  return text
    .replace(/<@&(\d+)>/g, (m, id) => (map.roles[id] ? `<@&${map.roles[id]}>` : m))
    .replace(/<#(\d+)>/g, (m, id) => (map.channels[id] ? `<#${map.channels[id]}>` : m))
    .replace(/<(a?):(\w+):(\d+)>/g, (m, a, name, id) => (map.emojis[id] ? `<${a}:${name}:${map.emojis[id]}>` : `:${name}:`));
}

function webhookName(name) {
  // Discord không cho tên webhook chứa "discord" hoặc "clyde"
  const safe = (name || 'Thành viên').replace(/discord|clyde/gi, (w) => `${w[0]}​${w.slice(1)}`);
  return safe.slice(0, 80);
}

function splitText(text, size = 2000) {
  const out = [];
  for (let k = 0; k < text.length; k += size) out.push(text.slice(k, k + size));
  return out;
}

async function copyMessages(i) {
  const map = store.get().clone;
  if (!map) return i.reply({ content: 'Chưa chạy `/clone chay` nên chưa biết kênh nào tương ứng kênh nào.', ...EPHEMERAL });
  if (running) return i.reply({ content: 'Đang có một lần sao chép chạy, đợi xong đã.', ...EPHEMERAL });

  const source = i.client.guilds.cache.get(map.sourceId);
  if (!source) return i.reply({ content: 'Bot không còn ở server cũ.', ...EPHEMERAL });
  const member = await source.members.fetch(i.user.id).catch(() => null);
  if (!member?.permissions.has(P.Administrator)) return i.reply({ content: 'Bạn phải có quyền Administrator ở server cũ.', ...EPHEMERAL });

  const srcId = i.options.getString('kenh');
  const src = source.channels.cache.get(srcId) ?? await source.channels.fetch(srcId).catch(() => null);
  const dst = i.guild.channels.cache.get(map.channels[srcId]);
  const textTypes = [CT.GuildText, CT.GuildAnnouncement];
  if (!src || !textTypes.includes(src.type)) return i.reply({ content: 'Chỉ chép được kênh chat thường hoặc kênh thông báo.', ...EPHEMERAL });
  if (!dst || !textTypes.includes(dst.type)) return i.reply({ content: 'Không tìm thấy kênh tương ứng ở server này.', ...EPHEMERAL });

  const limit = i.options.getInteger('so_luong') ?? 100;
  running = true;
  await i.deferReply(EPHEMERAL);

  let webhook;
  try {
    // Lấy tin gần nhất rồi đảo lại để gửi từ cũ tới mới
    const all = [];
    let before;
    while (all.length < limit) {
      const batch = await src.messages.fetch({ limit: Math.min(100, limit - all.length), before });
      if (!batch.size) break;
      all.push(...batch.values());
      before = batch.last().id;
    }
    const msgs = all.reverse().filter((m) => m.type === MessageType.Default || m.type === MessageType.Reply);
    if (!msgs.length) return await i.editReply('Kênh này không có tin nào để chép.');
    if (msgs.every((m) => !m.content) && msgs.some((m) => !m.attachments.size && !m.embeds.length)) {
      await i.editReply('⚠️ Tin nhắn đọc về bị trống nội dung. Hãy bật **Message Content Intent** cho bot trong Developer Portal rồi chạy lại.');
      return;
    }

    webhook = await dst.createWebhook({ name: 'Clone', reason: REASON });
    const maxSize = uploadLimit(i.guild);
    let sent = 0;
    let lastUpdate = 0;

    for (const m of msgs) {
      let content = rewriteMentions(m.content || '', map);
      const files = [];
      for (const a of m.attachments.values()) {
        if (a.size <= maxSize) files.push({ attachment: a.url, name: a.name });
        else content += `\n${a.url}`;
      }
      if (m.stickers.size) content += `\n*(sticker: ${[...m.stickers.values()].map((s) => s.name).join(', ')})*`;
      const embeds = m.embeds.filter((e) => e.data.type === 'rich').slice(0, 10).map((e) => e.toJSON());
      if (!content.trim() && !files.length && !embeds.length) continue;

      const who = {
        username: webhookName(m.member?.displayName ?? m.author.displayName ?? m.author.username),
        avatarURL: m.member?.displayAvatarURL({ size: 128 }) ?? m.author.displayAvatarURL({ size: 128 }),
        allowedMentions: { parse: [] }
      };
      const parts = content.trim() ? splitText(content) : [''];
      let last;
      for (let k = 0; k < parts.length; k++) {
        const final = k === parts.length - 1;
        last = await webhook.send({
          ...who,
          content: parts[k] || undefined,
          embeds: final ? embeds : [],
          files: final ? files : []
        }).catch(async () => (final && files.length
          // File lỗi khi tải lại thì gửi link thay thế
          ? webhook.send({ ...who, content: `${parts[k]}\n${files.map((f) => f.attachment).join('\n')}`.slice(0, 2000), embeds })
          : null));
      }
      if (m.pinned && last) await dst.messages.pin(last.id).catch(() => {});
      sent++;

      if (Date.now() - lastUpdate > 3000) {
        lastUpdate = Date.now();
        await i.editReply(`⏳ Đã chép ${sent}/${msgs.length} tin…`).catch(() => {});
      }
    }

    await i.editReply(`Đã chép **${sent}** tin từ **#${src.name}** sang ${dst}. Thread và nút bấm không chép được.`);
  } catch (err) {
    console.error('[clone tin-nhan]', err);
    await i.editReply(`Chép tin bị dừng: ${err.message}`).catch(() => {});
  } finally {
    await webhook?.delete(REASON).catch(() => {});
    running = false;
  }
}

// ============================================================
//  ĐIỀU HƯỚNG
// ============================================================
async function handleCommand(i) {
  const sub = i.options.getSubcommand();
  if (sub === 'xem-truoc') return preview(i);
  if (sub === 'chay') return run(i);
  if (sub === 'tin-nhan') return copyMessages(i);
}

async function autocomplete(i) {
  const focused = i.options.getFocused(true);
  const q = String(focused.value || '').toLowerCase();

  if (focused.name === 'nguon') {
    const choices = [...i.client.guilds.cache.values()]
      .filter((g) => g.id !== i.guildId && (!q || g.name.toLowerCase().includes(q) || g.id.includes(q)))
      .slice(0, 25)
      .map((g) => ({ name: `${g.name} (${g.id})`.slice(0, 100), value: g.id }));
    return i.respond(choices);
  }

  if (focused.name === 'kenh') {
    const map = store.get().clone;
    const source = map && i.client.guilds.cache.get(map.sourceId);
    if (!source) return i.respond([]);
    const choices = [...source.channels.cache.values()]
      .filter((c) => (c.type === CT.GuildText || c.type === CT.GuildAnnouncement) && map.channels[c.id])
      .filter((c) => !q || c.name.toLowerCase().includes(q))
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .slice(0, 25)
      .map((c) => ({ name: `#${c.name}`.slice(0, 100), value: c.id }));
    return i.respond(choices);
  }
  return i.respond([]);
}

module.exports = { command, handleCommand, autocomplete };
