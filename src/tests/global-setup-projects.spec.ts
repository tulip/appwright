import { describe, expect, test } from 'vitest';

import { withDependencies } from '../global-setup';

describe('withDependencies', () => {
  const projects = [
    { name: 'cleanup' },
    { name: 'setup', teardown: 'cleanup' },
    { name: 'login', dependencies: ['setup'] },
    { name: 'tests', dependencies: ['login'] },
    { name: 'other' },
  ];

  test('adds dependencies and their teardown projects transitively, in config order', () => {
    expect(withDependencies(projects, ['tests']).map((project) => project.name)).toEqual([
      'cleanup',
      'setup',
      'login',
      'tests',
    ]);
  });

  test('keeps a plain selection as it is and ignores unknown names', () => {
    expect(withDependencies(projects, ['other', 'nope']).map((project) => project.name)).toEqual([
      'other',
    ]);
  });

  test('survives a dependency cycle', () => {
    const cyclic = [
      { name: 'a', dependencies: ['b'] },
      { name: 'b', dependencies: ['a'] },
    ];
    expect(withDependencies(cyclic, ['a']).map((project) => project.name)).toEqual(['a', 'b']);
  });
});
