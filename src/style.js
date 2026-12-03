// Đổi tên role / category / kênh sang một style thống nhất khi /clone
const cfg = require('./config');

const S = cfg.cloneStyle;
const SEG = new Intl.Segmenter('vi', { granularity: 'grapheme' });
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;

// Chữ small caps (ᴀᴅᴍɪɴ) không có dạng chuẩn hoá, phải đổi tay
const SMALL_CAPS = Object.fromEntries(
  [...'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢғѕх'].map((c, i) => [c, 'ABCDEFGHIJKLMNOPQRSTUVWYZFSX'[i]])
);

const KEYWORDS = S.keywords.map(([pattern, emoji]) => [new RegExp(`\\b(?:${pattern})\\b`), emoji]);

const deaccent = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();

// Tách emoji đầu tiên ra khỏi phần chữ
function splitEmoji(name) {
  let emoji = null;
  let rest = '';
  for (const { segment } of SEG.segment(name)) {
    if (EMOJI_RE.test(segment)) {
      if (!emoji) emoji = segment;
      rest += ' ';
    } else {
      rest += segment;
    }
  }
  return { emoji, rest };
}

// Bỏ ký tự trang trí (┃ ・ 「」 ━ ✦ …), đưa chữ kiểu lạ (𝗔𝗗𝗠𝗜𝗡, ᴀᴅᴍɪɴ, Ⓐ) về chữ thường
function cleanText(raw) {
  let t = raw.normalize('NFKC');
  t = [...t].map((c) => SMALL_CAPS[c] ?? c).join('');
  t = t.normalize('NFC');
  t = t.replace(/[^\p{L}\p{M}\p{N}\s'&.!?+-]/gu, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N}!?]+$/u, '');
  return t;
}

function keywordEmoji(text) {
  const plain = deaccent(text).replace(/[-_]/g, ' ');
  for (const [re, emoji] of KEYWORDS) if (re.test(plain)) return emoji;
  return null;
}

const TEMPLATE_OF = {
  category: 'category',
  text: 'text', announcement: 'text', forum: 'text',
  voice: 'voice', stage: 'voice',
  role: 'role'
};

// kind: category | text | announcement | forum | voice | stage | role
function styleName(kind, original) {
  const { emoji, rest } = splitEmoji(original);
  const text = cleanText(rest);
  if (!text) return original; // Tên chỉ toàn emoji/ký tự: giữ nguyên

  const e = (S.keepOriginalEmoji && emoji) || keywordEmoji(text) || S.fallback[kind] || '';
  const slug = text.toLocaleLowerCase('vi').replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  const tpl = S.templates[TEMPLATE_OF[kind] || 'text'];

  let out = tpl
    .replace('{e}', e)
    .replace('{name}', slug)
    .replace('{Name}', text)
    .replace('{NAME}', text.toLocaleUpperCase('vi'));

  // Không có emoji thì bỏ luôn ký tự bao quanh emoji (「」, ┃)
  if (!e) out = out.replace(/^「」|^┃/u, '');
  out = out.replace(/\s+/g, ' ').trim();
  return out.slice(0, 100);
}

module.exports = { styleName, splitEmoji, cleanText };
