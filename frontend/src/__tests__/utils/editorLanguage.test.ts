import { getLanguageName } from '../../utils/editorLanguage';

describe('getLanguageName', () => {
  it.each([
    ['tool.py', 'Python'],
    ['Buffers.pyt', 'Python'],
    ['BUFFERS.PYT', 'Python'],
  ])('labels %s as %s', (filename, label) => {
    expect(getLanguageName(filename)).toBe(label);
  });

  it.each(['pyt', 'go', 'src/py'])('labels the extensionless name %s as Plain Text', (filename) => {
    expect(getLanguageName(filename)).toBe('Plain Text');
  });
});
