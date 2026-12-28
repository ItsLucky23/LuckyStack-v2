import { describe, it, expect } from 'vitest';

import { isTestFile, isTestDirectory } from './testFileConvention';

describe('isTestFile', () => {
  it('matches the test suffixes a runner would pick up', () => {
    for (const name of [
      'db.tests.ts', 'db.test.ts', 'db.spec.ts',
      'db.tests.tsx', 'db.test.js', 'db.spec.mjs', 'db.test.cjs', 'db.tests.mts',
    ]) {
      expect(isTestFile(name), name).toBe(true);
    }
  });

  it('does not match ordinary runtime modules', () => {
    for (const name of [
      'db.ts', 'index.ts', 'testHelpers.ts', 'latest.ts', 'manifest.ts',
      'contest.ts', 'spec.ts', 'my.tests.json',
    ]) {
      expect(isTestFile(name), name).toBe(false);
    }
  });

  it('examines only the last path segment', () => {
    expect(isTestFile('luckystack/login/db.tests.ts')).toBe(true);
    expect(isTestFile('some.tests.dir/db.ts')).toBe(false);
    expect(isTestFile('some.tests.dir\\db.ts')).toBe(false);
  });
});

describe('isTestDirectory', () => {
  it('recognises the conventional test folders', () => {
    expect(isTestDirectory('__tests__')).toBe(true);
    expect(isTestDirectory('__mocks__')).toBe(true);
  });

  it('leaves ordinary folders alone', () => {
    expect(isTestDirectory('helpers')).toBe(false);
    expect(isTestDirectory('tests')).toBe(false);
  });
});
