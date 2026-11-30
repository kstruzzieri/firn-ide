import { getLanguageName } from '../../utils/editorLanguage';

it('labels ArcGIS .pyt toolboxes as Python', () => {
  expect(getLanguageName('Buffers.pyt')).toBe('Python');
});
