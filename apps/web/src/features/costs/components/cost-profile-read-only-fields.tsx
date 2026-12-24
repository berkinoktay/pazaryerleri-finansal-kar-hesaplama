'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Currency } from '@/components/patterns/currency';
import { DefinitionList, type DefinitionListItem } from '@/components/patterns/definition-list';
import { EM_DASH } from '@/lib/format-percent';

import { isPurchaseProfile, type CostProfile } from '../types/cost-profile.types';

import { CostProfileTypeBadge } from './cost-profile-type-badge';

export interface CostProfileReadOnlyFieldsProps {
  profile: CostProfile;
}

/**
 * A cost profile's saved values as text, for a reader without DATA_WRITE.
 *
 * A viewer sees no write control, so these stand where a writer gets the edit form: a disabled
 * form would still render inputs and a save button. The terms are the form's own field labels,
 * and the values are the API's as sent (the amount is formatted, never computed).
 *
 * @useWhen showing a cost profile's fields to a reader who cannot edit it
 */
export function CostProfileReadOnlyFields({
  profile,
}: CostProfileReadOnlyFieldsProps): React.ReactElement {
  const t = useTranslations('costs.form.fields');
  const tChargeBasis = useTranslations('costs.chargeBasis');

  const items: DefinitionListItem[] = [
    { id: 'name', term: t('name'), description: profile.name },
    { id: 'type', term: t('type'), description: <CostProfileTypeBadge type={profile.type} /> },
    // A product cost has no choice of how it is charged, so its form has no such field either.
    ...(isPurchaseProfile(profile)
      ? []
      : [
          {
            id: 'chargeBasis',
            term: t('chargeBasis'),
            description: tChargeBasis(profile.chargeBasis),
          },
        ]),
    {
      id: 'amountGross',
      term: t('amountGross'),
      description: <Currency value={profile.amountGross} />,
    },
    {
      id: 'vatRate',
      term: t('vatRate'),
      description: <span className="tabular-nums">%{profile.vatRate}</span>,
    },
    {
      id: 'note',
      term: t('note'),
      description: profile.note !== null && profile.note.length > 0 ? profile.note : EM_DASH,
    },
  ];

  return <DefinitionList layout="stacked" items={items} />;
}
