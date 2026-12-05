// One confirmation dialog for the whole app (components/ConfirmDialog.svelte, mounted in App.svelte):
// `await confirmAction({...})` resolves true when the user confirms, false when they cancel or
// dismiss it. Asking again while one is open cancels the first.

export interface ConfirmRequest {
  title: string
  body?: string
  /** The confirm button's words ("Restart now"). */
  confirm: string
  /** The cancel button's words; "Cancel" by default. */
  cancel?: string
  /** A red confirm button, for something that destroys. */
  danger?: boolean
}

class Confirmer {
  open = $state<ConfirmRequest | null>(null)
  private settle: ((ok: boolean) => void) | null = null

  ask(request: ConfirmRequest): Promise<boolean> {
    this.answer(false)
    this.open = request
    return new Promise((resolve) => (this.settle = resolve))
  }

  answer(ok: boolean) {
    const settle = this.settle
    this.settle = null
    this.open = null
    settle?.(ok)
  }
}

export const confirmer = new Confirmer()

export const confirmAction = (request: ConfirmRequest) => confirmer.ask(request)

/** Before restarting into a downloaded update: the window closes, and replies still running stop. */
export const confirmRestart = (next: string | null | undefined) =>
  confirmAction({
    title: `Restart to install Tomo${next ? ` ${next}` : ''}?`,
    body: "Tomo closes and opens again on the new version. Replies still being written stop.\nIf you'd rather wait, it installs the next time you quit.",
    confirm: 'Restart now',
    cancel: 'Later'
  })
