import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSplashText, versionReport } from '../ui/splash.js';

test('buildSplashText includes the word-mark, location, provider/model, and mode', () => {
  const text = buildSplashText({
    location: 'D:\\some\\project',
    provider: 'anthropic',
    model: 'claude-sonnet-5',
    modeLabel: 'Manual',
  });

  assert.match(text, /█████/); // the word-mark itself
  assert.match(text, /D:\\some\\project/);
  assert.match(text, /anthropic · claude-sonnet-5/);
  assert.match(text, /Mode: Manual/);
});

test('baseUrl is included when given (local provider)', () => {
  const text = buildSplashText({
    location: '/tmp/project',
    provider: 'local',
    model: 'qwen3.8-27b',
    baseUrl: 'http://192.168.0.128:8080',
    modeLabel: 'Auto',
  });

  assert.match(text, /local · qwen3\.8-27b · http:\/\/192\.168\.0\.128:8080/);
});

test('baseUrl is omitted entirely when not given (anthropic)', () => {
  const text = buildSplashText({
    location: '/tmp/project',
    provider: 'anthropic',
    model: 'claude-sonnet-5',
    modeLabel: 'Manual',
  });

  assert.doesNotMatch(text, /·.*·/); // never a second separator when there's no baseUrl segment
});

test('the version sits to the right of the word-mark\'s bottom row', () => {
  const text = buildSplashText({ location: '/p', provider: 'local', model: 'm', modeLabel: 'Manual', version: '0.3.12' });
  const rows = text.split('\n');
  assert.equal(rows[4], '█████      █  █████  v0.3.12');
  assert.ok(!rows.slice(0, 4).some((r) => r.includes('v0.3.12')), 'only on the bottom row');
});

test('the AI name sits one row above the version, starting in the same column', () => {
  const text = buildSplashText({ location: '/p', provider: 'local', model: 'm', modeLabel: 'Manual', version: '0.3.12', aiName: 'Phoebe' });
  const rows = text.split('\n');
  assert.equal(rows[3], '█   █      █  █      My name is Phoebe');
  assert.equal(rows[4], '█████      █  █████  v0.3.12');
  assert.equal(rows[3].indexOf('My name'), rows[4].indexOf('v0.3.12'));
  const none = buildSplashText({ location: '/p', provider: 'local', model: 'm', modeLabel: 'Manual', version: '0.3.12' }).split('\n');
  assert.equal(none[3], '█   █      █  █      My name is Glitch (/set-AIName to rename)', 'no name set: the default and how to change it');
});

test('/version names the version, the install kind, Node and the OS', () => {
  assert.equal(
    versionReport('0.3.12', true, 'v26.9.0', 'win32 x64'),
    'o4c 0.3.12 - standalone exe\nNode v26.9.0 · win32 x64\nNewer one out? /update checks npm and GitHub.',
  );
  assert.match(versionReport('0.3.12', false, 'v24.0.0', 'linux x64'), /^o4c 0\.3\.12 - npm install/);
});
