import { visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';

function localTime(ms, year) {
  const date = new Date(ms);
  const two = n => String(n).padStart(2, '0');
  const day = `${two(date.getMonth() + 1)}/${two(date.getDate())}`;
  const prefix = date.getFullYear() === year ? '' : `${date.getFullYear()}/`;
  return `${prefix}${day} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

// Verified fields are already selected and validated by readUsage.
export function renderCard(model, theme, width, now = new Date()) {
  if (width < 2) return []; // No room for even one CJK character.
  const w = Math.min(width, 70);
  const muted = text => theme.fg('muted', text);
  const frame = text => theme.fg('dim', text);
  const bold = (color, text) => theme.fg(color, theme.bold(text));
  const title = bold('accent', 'Codex 额度');
  const data = model.kind === 'verified' ? model : undefined;
  const year = now.getFullYear();
  const time = ms => localTime(ms, year);
  const updated = data ? muted(`${time(data.fetchedAt)} 更新`) : '';
  const week = data?.weekly && {
    label: '周额度', value: `${bold('success', `${data.weekly.remaining}%`)} 剩余`,
    date: time(data.weekly.resetsAt),
  };
  const cards = data?.cards && {
    label: '重置卡', value: `${bold('accent', `${data.cards.count} 张`)} 可用`,
    date: data.cards.earliest === undefined ? undefined : time(data.cards.earliest),
  };
  const status = model.kind === 'error' ? muted(model.text) : '';
  const details = (label, date) => `${muted(label)} ${date}`;
  const stacked = [
    ...(week ? [`${week.label}  ${week.value}`, details('周额度重置', week.date)] : []),
    ...(cards ? [`${cards.label}  ${cards.value}`] : []),
    ...(cards?.date ? [details('最早到期', cards.date)] : []),
  ];
  if (w < 35) {
    return [title, updated, ...stacked, status].filter(Boolean).flatMap(line => wrapTextWithAnsi(line, w));
  }

  const pad = (text, cells) => text + ' '.repeat(cells - visibleWidth(text));
  const inside = w - 4;
  let body = stacked;
  if (w >= 59 && week && cards) {
    const left = [muted(week.label), week.value, details('重置', week.date)];
    const right = [muted(cards.label), cards.value, cards.date ? details('最早到期', cards.date) : ''];
    const leftMin = Math.max(...left.map(visibleWidth));
    const rightMin = Math.max(...right.map(visibleWidth));
    const columns = inside - 3;
    if (leftMin + rightMin <= columns) {
      const split = Math.max(leftMin, Math.min(Math.floor(columns / 2), columns - rightMin));
      body = left.map((text, i) => `${pad(text, split)} ${frame('│')} ${pad(right[i], columns - split)}`);
    }
  }

  const start = `${frame('╭─')} ${title} `;
  let stamp = updated ? ` ${updated} ` : '';
  if (w - visibleWidth(start + stamp) - 1 < 1) {
    body.unshift(updated);
    stamp = '';
  }
  const top = `${start}${frame('─'.repeat(w - visibleWidth(start + stamp) - 1))}${stamp}${frame('╮')}`;
  const row = text => `${frame('│')} ${pad(text, inside)} ${frame('│')}`;
  return [top, ...[...body, status].filter(Boolean).flatMap(line => wrapTextWithAnsi(line, inside)).map(row),
    frame(`╰${'─'.repeat(w - 2)}╯`)];
}
