import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { Button } from '@/components/ui/button';

import { render, screen, waitFor } from '../helpers/render';
import trMessages from '../../messages/tr.json';

const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

interface ControlledHarnessProps {
  initialOpen?: boolean;
  onConfirm?: () => void | Promise<void>;
  loading?: boolean;
  tone?: 'destructive' | 'default';
  cancelLabel?: string;
  onCloseAutoFocus?: (event: Event) => void;
}

function ControlledHarness({
  initialOpen = true,
  onConfirm = () => undefined,
  loading,
  tone,
  cancelLabel,
  onCloseAutoFocus,
}: ControlledHarnessProps): React.ReactElement {
  const [open, setOpen] = React.useState(initialOpen);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      title="Test başlığı"
      description="Test açıklaması"
      confirmLabel="Onayla"
      cancelLabel={cancelLabel}
      onConfirm={onConfirm}
      loading={loading}
      tone={tone}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}

describe('<ConfirmDialog>', () => {
  describe('controlled mode', () => {
    it('renders title + description + buttons when open', () => {
      render(<ControlledHarness />);
      expect(screen.getByRole('heading', { name: 'Test başlığı' })).toBeInTheDocument();
      expect(screen.getByText('Test açıklaması')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Onayla' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Vazgeç' })).toBeInTheDocument();
    });

    it('renders nothing when closed', () => {
      render(<ControlledHarness initialOpen={false} />);
      expect(screen.queryByRole('heading', { name: 'Test başlığı' })).not.toBeInTheDocument();
    });

    it('uses the cancelLabel prop override instead of the default catalog string', () => {
      render(<ControlledHarness cancelLabel="Kapat" />);
      expect(screen.getByRole('button', { name: 'Kapat' })).toBeInTheDocument();
      // Default common.cancel is "Vazgeç" — confirm the prop override replaces it.
      expect(screen.queryByRole('button', { name: 'Vazgeç' })).not.toBeInTheDocument();
    });
  });

  describe('trigger mode', () => {
    it('opens the dialog when the trigger is clicked', async () => {
      const { user } = render(
        <ConfirmDialog
          trigger={<Button>Aç</Button>}
          title="Trigger başlığı"
          confirmLabel="Tamam"
          onConfirm={vi.fn()}
        />,
      );

      // Dialog content not in DOM until trigger is clicked.
      expect(screen.queryByRole('heading', { name: 'Trigger başlığı' })).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Aç' }));

      expect(screen.getByRole('heading', { name: 'Trigger başlığı' })).toBeInTheDocument();
    });
  });

  describe('confirmation', () => {
    it('fires onConfirm when the confirm button is clicked', async () => {
      const onConfirm = vi.fn();
      const { user } = render(<ControlledHarness onConfirm={onConfirm} />);

      await user.click(screen.getByRole('button', { name: 'Onayla' }));

      expect(onConfirm).toHaveBeenCalledOnce();
    });

    it('awaits an async onConfirm before closing the dialog', async () => {
      let resolve: (() => void) | undefined;
      const onConfirm = vi.fn<() => Promise<void>>().mockImplementation(
        () =>
          new Promise<void>((r) => {
            resolve = r;
          }),
      );
      const { user } = render(<ControlledHarness onConfirm={onConfirm} />);

      await user.click(screen.getByRole('button', { name: 'Onayla' }));
      // Promise pending — dialog still open.
      expect(screen.getByRole('heading', { name: 'Test başlığı' })).toBeInTheDocument();

      resolve?.();
      await waitFor(() => {
        expect(screen.queryByRole('heading', { name: 'Test başlığı' })).not.toBeInTheDocument();
      });
    });

    it('keeps the dialog open when onConfirm rejects', async () => {
      const onConfirm = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('failed'));
      const { user } = render(<ControlledHarness onConfirm={onConfirm} />);

      await user.click(screen.getByRole('button', { name: 'Onayla' }));

      await waitFor(() => {
        expect(onConfirm).toHaveBeenCalledOnce();
      });
      // Dialog stays mounted on failure so the user can retry / cancel.
      expect(screen.getByRole('heading', { name: 'Test başlığı' })).toBeInTheDocument();
    });
  });

  describe('loading state', () => {
    it('disables both buttons when loading=true', () => {
      render(<ControlledHarness loading />);
      // When loading the spinner's status-role label shifts the confirm
      // button's accessible name to "Loading Onayla"; match with regex.
      expect(screen.getByRole('button', { name: /Onayla/ })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Vazgeç' })).toBeDisabled();
    });

    it('renders a status-role spinner inside the confirm button when loading', () => {
      render(<ControlledHarness loading />);
      expect(screen.getByRole('status')).toBeInTheDocument();
    });

    it('disables both buttons during async pending state', async () => {
      let resolve: (() => void) | undefined;
      const onConfirm = vi.fn<() => Promise<void>>().mockImplementation(
        () =>
          new Promise<void>((r) => {
            resolve = r;
          }),
      );
      const { user } = render(<ControlledHarness onConfirm={onConfirm} />);

      await user.click(screen.getByRole('button', { name: 'Onayla' }));

      await waitFor(() => {
        // Confirm button's accessible name flips to "Loading Onayla" once
        // the spinner mounts mid-pending; match by regex.
        expect(screen.getByRole('button', { name: /Onayla/ })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Vazgeç' })).toBeDisabled();
      });

      resolve?.();
    });

    it('confirmDisabled disables the confirm button and leaves cancel enabled', () => {
      render(
        <ConfirmDialog
          open
          onOpenChange={vi.fn()}
          title="Waiting title"
          confirmLabel="Proceed"
          onConfirm={vi.fn()}
          confirmDisabled
        />,
      );

      expect(screen.getByRole('button', { name: 'Proceed' })).toBeDisabled();
      expect(screen.getByRole('button', { name: tCommon('cancel') })).toBeEnabled();
    });
  });

  describe('pending confirm', () => {
    it('Escape during a pending confirm keeps the dialog open; the result still closes it', async () => {
      let resolve: (() => void) | undefined;
      const onConfirm = vi.fn<() => Promise<void>>().mockImplementation(
        () =>
          new Promise<void>((r) => {
            resolve = r;
          }),
      );
      const onOpenChange = vi.fn<(open: boolean) => void>();
      function PendingHarness(): React.ReactElement {
        const [open, setOpen] = React.useState(true);
        return (
          <ConfirmDialog
            open={open}
            onOpenChange={(next) => {
              onOpenChange(next);
              setOpen(next);
            }}
            title="Pending title"
            confirmLabel="Proceed"
            onConfirm={onConfirm}
          />
        );
      }
      const { user } = render(<PendingHarness />);

      await user.click(screen.getByRole('button', { name: 'Proceed' }));
      await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());

      // Escape is ignored while the action runs, like the disabled Cancel button.
      await user.keyboard('{Escape}');
      expect(screen.getByRole('alertdialog')).toBeInTheDocument();
      expect(onOpenChange).not.toHaveBeenCalled();

      // The action's result still closes the dialog.
      resolve?.();
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  describe('cancel', () => {
    it('clicking Cancel closes the dialog without firing onConfirm', async () => {
      const onConfirm = vi.fn();
      const { user } = render(<ControlledHarness onConfirm={onConfirm} />);

      await user.click(screen.getByRole('button', { name: 'Vazgeç' }));

      await waitFor(() => {
        expect(screen.queryByRole('heading', { name: 'Test başlığı' })).not.toBeInTheDocument();
      });
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('onCloseAutoFocus runs on close and decides where the focus goes', async () => {
      // A controlled dialog has no trigger to return the focus to: the caller names one.
      let target: HTMLElement | null = null;
      const onCloseAutoFocus = vi.fn((event: Event) => {
        event.preventDefault();
        target?.focus();
      });
      const { user } = render(
        <>
          <button type="button">Hedef</button>
          <ControlledHarness onCloseAutoFocus={onCloseAutoFocus} />
        </>,
      );
      // The modal hides the rest of the page from the accessibility tree while it is open.
      target = screen.getByRole('button', { name: 'Hedef', hidden: true });

      await user.click(screen.getByRole('button', { name: 'Vazgeç' }));

      await waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalledTimes(1));
      expect(target).toHaveFocus();
    });
  });
});
