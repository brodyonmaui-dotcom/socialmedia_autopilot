"use client";

import { createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { Button, ButtonLink, Dialog, InlineNotice } from "../ui/index.js";
import { useKeptForm, type KeptAction } from "./kept-form.js";

const Send = createContext<ReturnType<typeof useKeptForm>["send"] | null>(null);

/** Why it was refused, above the buttons on phones and beside them on a computer. Goes last in a Dialog footer. */
export const FooterError = ({ children }: { children: string | null }) =>
  children ? (
    <InlineNotice tone="danger" live className="min-w-0 sm:order-first sm:mr-auto">
      {children}
    </InlineNotice>
  ) : null;

/** Dialog around the forms he fills in (`DialogForm`): Cancel and `submit` (sends the form with `formId`) at the bottom. It stays open with the reason when the server refuses. */
export function FormDialog({ title, size, closeHref, formId, submit, children }: { title: string; size?: "md" | "lg"; closeHref: string; formId: string; submit: string; children: ReactNode }) {
  const { error, busy, send } = useKeptForm();
  return (
    <Dialog
      open
      closeHref={closeHref}
      title={title}
      size={size}
      footer={
        <>
          <ButtonLink href={closeHref} variant="outline">
            Cancel
          </ButtonLink>
          <Button type="submit" form={formId} variant="solid" disabled={busy}>
            {busy ? "Working…" : submit}
          </Button>
          <FooterError>{error}</FooterError>
        </>
      }
    >
      <Send.Provider value={send}>{children}</Send.Provider>
    </Dialog>
  );
}

/** A form inside a FormDialog. */
export function DialogForm({ action, ...rest }: { action: KeptAction } & Omit<ComponentProps<"form">, "action" | "onSubmit">) {
  return <form {...rest} onSubmit={useContext(Send)!(action)} />;
}
