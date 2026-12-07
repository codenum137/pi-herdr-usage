import { usageLines, watchUsage } from './view.js';

const { stdin, stdout } = process;
if (!stdin.isTTY || !stdout.isTTY) console.log(usageLines().join('\n'));
else {
  stdin.setRawMode(true);
  const stop = watchUsage(text => stdout.write(`\x1b[2J\x1b[H${text}\n\nEsc / q / Enter 关闭\n`));
  function close() {
    stop();
    stdin.setRawMode(false);
    stdin.off('data', onInput);
    stdin.pause();
  }
  function onInput(key) { if (['\x1b', 'q', '\r', '\n', '\x03'].includes(key.toString())) close(); }
  stdin.on('data', onInput);
  stdin.once('end', close);
}
