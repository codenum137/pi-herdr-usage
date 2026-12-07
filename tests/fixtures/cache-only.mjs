import { appendFileSync } from 'node:fs';

const log = process.env.PHU_TEST_LOG;
if (!log) throw new Error('需要隔离日志路径');

export default function installTestFixture(pi) {
  pi.on('session_start', event => {
    globalThis.fetch = () => {
      appendFileSync(`${log}.network`, 'unexpected fetch\n');
      throw new Error('查看额度不应联网');
    };
    if (event.reason === 'reload') appendFileSync(`${log}.reload`, 'reload\n');
  });
  pi.on('input', event => {
    if (event.text === 'PHU_WIDGET_DRAFT') return { action: 'handled' };
  });
}
