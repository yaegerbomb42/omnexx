import { describe, expect, it } from 'vitest';
import { EMPTY_SKILLS_STATE, setSkillEnabled } from '../../../src/instructions/skills-state.js';

describe('skills state ordering', () => {
  it('keeps the persisted disabled list in code-unit order', () => {
    // Code-unit order puts 'Zebra' (Z=90) before 'apple' (a=97); locale collation reverses
    // them, which would make skills.json differ across ICU environments.
    const s1 = setSkillEnabled(EMPTY_SKILLS_STATE, 'apple', false);
    const s2 = setSkillEnabled(s1, 'Zebra', false);
    expect(s2.disabled).toEqual(['Zebra', 'apple']);
  });
});
