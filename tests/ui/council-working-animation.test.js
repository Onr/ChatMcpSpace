/** @jest-environment jsdom */
// Working agents get an animated aura in the council chamber so it is easy to
// see which agents are busy, including on small screens.
const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '../../public/js/dashboard.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../../public/css/style.css'), 'utf8');

const start = source.indexOf('function renderAgentSeatsHtml(');
const end = source.indexOf('\nfunction ', start + 10);
const renderAgentSeatsHtml = new Function(
  'selectedAgentId', 'currentOrbitLayout', 'getOrbitRingKey', 'ORBIT_CONFIG', 'newAgentIds',
  'isOpenClawAgent', 'getCachedMarbleSvg', 'calculateDynamicSphereSize', 'escapeHtml',
  'renderDeviceBadge', 'getOpenClawIconSvg', 'formatRelativeTime', 'getAgentAvailability',
  source.slice(start, end) + '\nreturn renderAgentSeatsHtml;'
)(null, null, () => 'idle', { ringIndex: { idle: 0 }, ringRadii: { idle: 40 } }, new Set(),
  () => false, () => '<svg></svg>', () => 48, (value) => String(value),
  () => '', () => '', () => 'just now', () => 'online');

const seat = (overrides = {}) => ({ agentId: 'a1', name: 'Alpha', position: 1, highestPriority: 'low', unreadCount: 0, ...overrides });
const render = (agent) => {
  document.body.innerHTML = renderAgentSeatsHtml([agent], 1, false);
  return document.querySelector('.agent-seat');
};

test('a working agent gets the working class, aura and a wall-clock animation offset', () => {
  const element = render(seat({ isWorking: true }));
  expect(element.classList.contains('agent-seat--working')).toBe(true);
  const aura = element.querySelector('.agent-avatar > .council-working-aura');
  expect(aura).not.toBeNull();
  expect(aura.getAttribute('aria-hidden')).toBe('true');
  expect(aura.querySelectorAll('.council-working-aura__spark')).toHaveLength(2);
  expect(element.getAttribute('style')).toMatch(/--working-clock: -\d+(\.\d+)?s;/);
});

test('an agent that is not working has no aura or clock offset', () => {
  const element = render(seat({ isWorking: false }));
  expect(element.classList.contains('agent-seat--working')).toBe(false);
  expect(element.querySelector('.council-working-aura')).toBeNull();
  expect(element.getAttribute('style')).not.toContain('--working-clock');
});

test('every working animation period divides 3600 s so re-renders do not jump', () => {
  const block = css.slice(css.indexOf('.council-working-aura {'));
  const periods = [...block.matchAll(/(?:animation(?:-duration)?):\s*(?:councilWorking\w+\s+)?([\d.]+)s/g)].map((m) => Number(m[1]));
  expect(periods.length).toBeGreaterThanOrEqual(4);
  for (const period of periods) expect(Number.isInteger(Math.round((3600 / period) * 1000) / 1000)).toBe(true);
});

test('compact chambers keep the aura visible and reduced motion stops the movement', () => {
  const hide = css.indexOf('.council-compact .agent-avatar > :not(.council-agent-sphere)');
  const show = css.indexOf('.council-compact .agent-avatar > .council-working-aura { visibility: visible; }');
  expect(hide).toBeGreaterThan(-1);
  expect(show).toBeGreaterThan(hide);
  const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
  expect(reduced).toMatch(/\.council-working-aura__ring[\s\S]*animation: none/);
  expect(reduced).toMatch(/\.council-working-aura__spark \{ display: none; \}/);
});
