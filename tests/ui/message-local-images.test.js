/** @jest-environment jsdom */
const fs = require('fs');
const path = require('path');
const dashboard = fs.readFileSync(path.join(__dirname, '../../public/js/dashboard.js'), 'utf8');
const source = dashboard.slice(dashboard.indexOf('function replaceUnreachableImages('), dashboard.indexOf('function escapeHtml('));
const replaceUnreachableImages = new Function(source + ';return replaceUnreachableImages;')();

test('an image linked by a path on the agent computer becomes a visible note', () => {
  const html = replaceUnreachableImages('<p>See <img src="/home/ubuntu/project/shot%20one.png" alt=""> and ' +
    '<img src="C:\\Users\\me\\a.png" alt="Settings &lt;b&gt;"></p>');
  document.body.innerHTML = html;
  expect(document.querySelector('img')).toBeNull();
  const notes = [...document.querySelectorAll('.message-image-unavailable')].map(note => note.textContent);
  expect(notes).toEqual([
    '[Image "shot one.png" is on the agent\'s computer and was not uploaded]',
    '[Image "Settings <b>" is on the agent\'s computer and was not uploaded]'
  ]);
  expect(document.querySelector('b')).toBeNull();
});

test('web, data and blob images are kept', () => {
  const html = '<img src="https://example.test/a.png" alt="a"><img src="data:image/png;base64,AA==" alt="b"><img src="blob:x" alt="c">';
  document.body.innerHTML = replaceUnreachableImages(html);
  expect(document.querySelectorAll('img')).toHaveLength(3);
  expect(replaceUnreachableImages('<p>no images</p>')).toBe('<p>no images</p>');
});

// Feedback 12-07 11:36: links in chats "did not work". Agents link files on
// their own computer; the sanitizer drops those addresses, leaving dead links.
test('a link to a file on the agent computer becomes text with a note; web links open in a new tab', () => {
  const html = '<p><a>Open the interactive report</a> · <a href="reports/a2/index.html">Dataset</a> · ' +
    '<a href="https://example.test/x">Web</a> · <a href="mailto:a@example.test">Mail</a></p>';
  document.body.innerHTML = replaceUnreachableImages(html);
  const notes = [...document.querySelectorAll('.message-link-unavailable')];
  expect(notes.map(note => note.textContent)).toEqual([
    'Open the interactive report (on the agent\'s computer)', 'Dataset (on the agent\'s computer)'
  ]);
  expect(notes[0].title).toMatch(/Agent Space/);
  const links = [...document.querySelectorAll('a')];
  expect(links.map(link => link.getAttribute('href'))).toEqual(['https://example.test/x', 'mailto:a@example.test']);
  expect(links.every(link => link.target === '_blank' && link.rel === 'noopener noreferrer')).toBe(true);
});
