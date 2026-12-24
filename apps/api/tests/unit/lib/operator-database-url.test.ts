import { describe, expect, it } from 'vitest';

import { describeOperatorTarget, OperatorDatabaseUrlError } from '@/lib/operator-database-url';

// The rest of the module is covered through its first user in platform-admin-args.test.ts;
// this file pins that the messages name the variable the caller reads.
const VARIABLE = 'SOME_DATABASE_URL';
const REF = 'abcdefghij0123456789';

describe('describeOperatorTarget', () => {
  it('names the project on a Supabase shared pooler', () => {
    const url = new URL(
      `postgresql://postgres.${REF}:pass@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`,
    );
    expect(describeOperatorTarget(VARIABLE, url).display).toBe(
      `aws-0-eu-central-1.pooler.supabase.com:5432/postgres (project ${REF})`,
    );
  });

  it.each([
    ['no database name', 'postgresql://user:pass@db.example.test:5432/'],
    [
      'a pooler user without a project ref',
      'postgresql://postgres:pass@aws-0-eu-central-1.pooler.supabase.com:5432/postgres',
    ],
  ])('refuses %s, naming the variable of the caller', (_case, raw) => {
    const describeTarget = (): unknown => describeOperatorTarget(VARIABLE, new URL(raw));
    expect(describeTarget).toThrow(OperatorDatabaseUrlError);
    expect(describeTarget).toThrow(VARIABLE);
  });
});
