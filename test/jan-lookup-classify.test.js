import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyJanCode, expectedCheckDigit, isValidJanCheckDigit } from '../src/janLookup.js';

test('expected check digit matches the EAN formula', () => {
  assert.equal(expectedCheckDigit('4987035348702'), 2);
  assert.equal(expectedCheckDigit('4902777238333'), 3);
  assert.equal(isValidJanCheckDigit('4902777238333'), true);
  assert.equal(isValidJanCheckDigit('4902777238334'), false);
  assert.equal(expectedCheckDigit('4902777238334'), 3);
  assert.equal(expectedCheckDigit('123'), null);
});

test('classifies standard japanese JAN codes', () => {
  assert.equal(classifyJanCode('4902777238333').kind, '通常のJAN（13桁）');
  assert.equal(classifyJanCode('4501234567890').kind, '通常のJAN（13桁）');
  assert.equal(classifyJanCode('49010020').kind, '通常のJAN（8桁）');
});

test('classifies in-store and NON-PLU ranges', () => {
  assert.equal(classifyJanCode('2101234567890').kind, 'インストアコード（NON-PLU）');
  assert.equal(classifyJanCode('2501234567890').kind, 'インストアコード（NON-PLU）');
  assert.equal(classifyJanCode('2901234567890').kind, 'インストアコード');
  assert.equal(classifyJanCode('2001234567890').kind, 'インストアコード');
  assert.match(classifyJanCode('2101234567890').detail, /多分/);
});

test('classifies publication codes', () => {
  assert.equal(classifyJanCode('4910123456789').kind, '雑誌コード');
  assert.equal(classifyJanCode('9784123456786').kind, 'ISBN（書籍）');
  assert.equal(classifyJanCode('9771234567890').kind, 'ISSN（定期刊行物）');
});

test('classifies overseas EAN', () => {
  assert.equal(classifyJanCode('3012345678901').kind, 'EAN（フランス）');
});
