import { COST_PROFILE_NAME_MAX_LENGTH, formatCurrency } from '@pazarsync/utils';
import { type JsonBodyType } from 'msw';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { QuickCostConvertDialog } from '@/features/costs/components/quick-cost-convert-dialog';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { whileOfflineRendered } from '../../../helpers/offline';
import { createTestQueryClient, render, screen, waitFor, within } from '../../../helpers/render';

const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));

const tConvert = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.convertDialog',
});
const tValidation = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.form.validation',
});
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONVERT_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/quick-costs/convert`;
const PROFILE_NAME = 'Flag 100x150';
const QUICK_AMOUNT = { amountGross: '1250.50', vatRate: 20 };

interface ConvertReply {
  status: number;
  body: JsonBodyType;
  /** Holds the answer until the promise resolves. */
  gate?: Promise<void>;
}

const CONVERTED: ConvertReply = {
  status: 200,
  body: makeCostProfile({ organizationId: ORG_ID, name: PROFILE_NAME, ...QUICK_AMOUNT }),
};

/** Answers the convert route and keeps the request bodies. */
function serveConvert(reply: ConvertReply): { bodies: unknown[] } {
  const bodies: unknown[] = [];
  server.use(
    http.post(CONVERT_URL, async ({ request }) => {
      bodies.push(await request.json());
      if (reply.gate !== undefined) await reply.gate;
      return HttpResponse.json(reply.body, { status: reply.status });
    }),
  );
  return { bodies };
}

// Holds the open state, as the cost popover that opens the dialog does.
function Harness({ onChanged }: { onChanged?: () => void }): React.ReactElement {
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <QuickCostConvertDialog
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        quickAmount={QUICK_AMOUNT}
        open={open}
        onOpenChange={setOpen}
        onChanged={onChanged}
      />
    </>
  );
}

const convertDialog = (): HTMLElement => screen.getByRole('dialog', { name: tConvert('title') });
const nameField = (): HTMLElement =>
  within(convertDialog()).getByRole('textbox', { name: tConvert('nameLabel') });
const submitButton = (): HTMLElement =>
  within(convertDialog()).getByRole('button', { name: tConvert('confirm') });

beforeEach(() => {
  toastSuccess.mockReset();
});

describe('QuickCostConvertDialog', () => {
  it('shows the amount and the rate in the description', () => {
    render(<Harness />);

    expect(convertDialog()).toHaveAccessibleDescription(
      tConvert('description', {
        amount: formatCurrency(QUICK_AMOUNT.amountGross),
        rate: QUICK_AMOUNT.vatRate,
      }),
    );
  });

  it('a blank name shows the required message and sends nothing', async () => {
    const { bodies } = serveConvert(CONVERTED);
    const { user } = render(<Harness />);

    await user.type(nameField(), '   ');
    await user.click(submitButton());

    expect(await screen.findByText(tValidation('nameRequired'))).toBeInTheDocument();
    expect(nameField()).toHaveAttribute('aria-invalid', 'true');
    expect(bodies).toHaveLength(0);
  });

  it('a name over the limit shows the limit and sends nothing', async () => {
    const { bodies } = serveConvert(CONVERTED);
    const { user } = render(<Harness />);

    await user.click(nameField());
    await user.paste('a'.repeat(COST_PROFILE_NAME_MAX_LENGTH + 1));
    await user.click(submitButton());

    expect(
      await screen.findByText(tValidation('nameTooLong', { max: COST_PROFILE_NAME_MAX_LENGTH })),
    ).toBeInTheDocument();
    expect(bodies).toHaveLength(0);
  });

  it('a valid name posts and closes, and the success toast names the profile', async () => {
    const { bodies } = serveConvert(CONVERTED);
    const onChanged = vi.fn();
    const { user } = render(<Harness onChanged={onChanged} />);

    await user.type(nameField(), `${PROFILE_NAME}{Enter}`);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodies).toEqual([{ variantId: VARIANT_ID, name: PROFILE_NAME }]);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tConvert('success', { name: PROFILE_NAME }));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('a 409 keeps the dialog open with the name field focused', async () => {
    const { bodies } = serveConvert({
      status: 409,
      body: problemApiError(409, 'COST_PROFILE_NAME_TAKEN').problem,
    });
    const onChanged = vi.fn();
    const { user } = render(<Harness onChanged={onChanged} />);

    await user.type(nameField(), PROFILE_NAME);
    await user.click(submitButton());

    await waitFor(() => expect(bodies).toHaveLength(1));
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(nameField()).toHaveValue(PROFILE_NAME);
    expect(submitButton()).toBeEnabled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a 422 on the name shows its message under the field', async () => {
    serveConvert({
      status: 422,
      body: validationApiError([{ field: 'name', code: 'NAME_REQUIRED' }]).problem,
    });
    const { user } = render(<Harness />);

    await user.type(nameField(), PROFILE_NAME);
    await user.click(submitButton());

    expect(await screen.findByText(tValidation('nameRequired'))).toBeInTheDocument();
    await waitFor(() => expect(nameField()).toHaveFocus());
  });

  it('a 422 on another field shows the form-level message instead of failing silently', async () => {
    serveConvert({
      status: 422,
      body: validationApiError([{ field: 'variantId', code: 'INVALID_UUID' }]).problem,
    });
    const { user } = render(<Harness />);

    await user.type(nameField(), PROFILE_NAME);
    await user.click(submitButton());

    expect(await within(convertDialog()).findByRole('alert')).toHaveTextContent(
      tCommon('errors.VALIDATION_ERROR'),
    );
  });

  it('stays open while the convert is being written', async () => {
    const answer = hold();
    const { bodies } = serveConvert({ ...CONVERTED, gate: answer.promise });
    const { user } = render(<Harness />);

    try {
      await user.type(nameField(), `${PROFILE_NAME}{Enter}`);
      await waitFor(() => expect(bodies).toHaveLength(1));
      await user.keyboard('{Escape}');
      await user.type(nameField(), '{Enter}');

      expect(convertDialog()).toBeInTheDocument();
      expect(submitButton()).toBeDisabled();
      expect(bodies).toHaveLength(1);
    } finally {
      answer.release();
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offline it cannot be sent, by the button or by Enter, and the note says why', async () => {
    const { bodies } = serveConvert(CONVERTED);
    const queryClient = createTestQueryClient();
    const { user } = render(<Harness />, { queryClient });

    await whileOfflineRendered(queryClient, async () => {
      await user.type(nameField(), `${PROFILE_NAME}{Enter}`);

      expect(submitButton()).toBeDisabled();
      expect(
        within(convertDialog()).getByText(tCommon('networkStatus.sendDisabled')),
      ).toBeInTheDocument();
      expect(bodies).toHaveLength(0);
    });
  });

  it('a reopened dialog starts with an empty name', async () => {
    const { user } = render(<Harness />);
    await user.type(nameField(), PROFILE_NAME);
    await user.click(within(convertDialog()).getByRole('button', { name: tCommon('cancel') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await user.click(screen.getByRole('button', { name: 'Open' }));

    expect(nameField()).toHaveValue('');
  });
});
