import { describe, expect, it } from 'vitest';

import { toMultipartFormData } from '@/lib/multipart-form-data';

const FILE_FIELD = 'file';
const FILE_NAME = 'tariff.xlsx';

function xlsxFile(): File {
  return new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], FILE_NAME);
}

describe('toMultipartFormData', () => {
  it('puts the file first under its field, then the fields in order', () => {
    const formData = toMultipartFormData(FILE_FIELD, xlsxFile(), { title: 'Rates', note: 'x' });

    const entries = [...formData.entries()];
    expect(entries.map(([key]) => key)).toEqual([FILE_FIELD, 'title', 'note']);
    const file = formData.get(FILE_FIELD);
    expect(file instanceof File ? file.name : null).toBe(FILE_NAME);
    expect(formData.get('title')).toBe('Rates');
  });

  it('leaves out a field whose value is undefined', () => {
    const formData = toMultipartFormData(FILE_FIELD, xlsxFile(), { title: undefined });

    expect(formData.has('title')).toBe(false);
  });

  it('sends an empty string as an empty part (a cleared value, not a missing one)', () => {
    const formData = toMultipartFormData(FILE_FIELD, xlsxFile(), { title: '' });

    expect(formData.has('title')).toBe(true);
    expect(formData.get('title')).toBe('');
  });
});
