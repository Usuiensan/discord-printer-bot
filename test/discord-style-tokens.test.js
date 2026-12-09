import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDiscordStyleTokens } from '../src/discordContent.js';

test('closed double asterisks are parsed as bold', () => {
  assert.deepEqual(parseDiscordStyleTokens('a **bold** z'), [
    { text: 'a ', bold: false, underline: false },
    { text: 'bold', bold: true, underline: false },
    { text: ' z', bold: false, underline: false }
  ]);
});

test('unclosed double asterisks remain plain text', () => {
  assert.deepEqual(parseDiscordStyleTokens('a **not bold'), [
    { text: 'a **not bold', bold: false, underline: false }
  ]);
});

test('unclosed double underscores remain plain text', () => {
  assert.deepEqual(parseDiscordStyleTokens('a __not underline'), [
    { text: 'a __not underline', bold: false, underline: false }
  ]);
});

test('closed double angle brackets are parsed as inline small font', () => {
  assert.deepEqual(parseDiscordStyleTokens('8,230<<.2>>円'), [
    { text: '8,230', bold: false, underline: false },
    { text: '.2', bold: false, underline: false, small: true },
    { text: '円', bold: false, underline: false }
  ]);
});

test('unclosed or empty double angle brackets remain plain text', () => {
  assert.deepEqual(parseDiscordStyleTokens('a <<not small'), [
    { text: 'a <<not small', bold: false, underline: false }
  ]);
  assert.deepEqual(parseDiscordStyleTokens('a <<>> z'), [
    { text: 'a <<>> z', bold: false, underline: false }
  ]);
});
