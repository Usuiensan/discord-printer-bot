import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRawEscposHexPayload, parseRawEscposMessageCommand } from '../src/rawEscpos.js';

const baseConfig = {
  messageCommandPrefix: '!',
  rawEscposUserIds: [],
  rawEscposAdminUserIds: ['admin-1'],
  rawEscposMaxBytes: 4096
};

test('any user can run !raw-escpos without being in rawEscposUserIds', () => {
  const result = parseRawEscposMessageCommand(
    { author: { id: 'random-user' }, content: '!raw-escpos 1B 40 48 65 6C 6C 6F 0A' },
    baseConfig
  );
  assert.deepEqual(result.bytes, Buffer.from('1B4048656C6C6F0A', 'hex'));
});

test('accepts hex without spaces and with arbitrary newlines or blank lines', () => {
  const compact = parseRawEscposMessageCommand(
    { author: { id: 'u1' }, content: '!raw-escpos 1B4048656C6C6F0A' },
    baseConfig
  );
  assert.deepEqual(compact.bytes, Buffer.from('1B4048656C6C6F0A', 'hex'));

  const multiline = parseRawEscposMessageCommand(
    {
      author: { id: 'u1' },
      content: '!raw-escpos\n\n1B40\n\n4865\n6C\n6C6F\n\n\n0A\n'
    },
    baseConfig
  );
  assert.deepEqual(multiline.bytes, Buffer.from('1B4048656C6C6F0A', 'hex'));

  const splitMidByte = parseRawEscposHexPayload('1\nB\r\n4\n\n0');
  assert.deepEqual(splitMidByte, Buffer.from([0x1b, 0x40]));
});

test('accepts whole message wrapped in a code block', () => {
  const fenced = parseRawEscposMessageCommand(
    {
      author: { id: 'u2' },
      content: '```text\n!raw-escpos\n1B40\n0A\n```'
    },
    baseConfig
  );
  assert.deepEqual(fenced.bytes, Buffer.from([0x1b, 0x40, 0x0a]));
});

test('still blocks dangerous device-setting commands for non-admin users', () => {
  assert.throws(
    () => parseRawEscposMessageCommand(
      { author: { id: 'u1' }, content: '!raw-escpos 1D2845030001494E' },
      baseConfig
    ),
    /制限付きコマンド/
  );
  const adminOk = parseRawEscposMessageCommand(
    { author: { id: 'admin-1' }, content: '!raw-escpos 1D2845030001494E' },
    baseConfig
  );
  assert.deepEqual(adminOk.bytes, Buffer.from('1D2845030001494E', 'hex'));
});
