"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";

/** A form action that redirects when it worked and answers with the reason when it didn't. */
export type KeptAction = (fd: FormData) => Promise<{ error: string } | void>;

/** Runs it: the reason to show, or null. A redirect goes on to Next. */
export async function refusalOf(action: KeptAction, fd: FormData): Promise<string | null> {
  try {
    return (await action(fd))?.error ?? null;
  } catch (err) {
    unstable_rethrow(err);
    return "No answer from the server. What you entered is still here: check your connection and try again.";
  }
}

/** For forms he fills in: a refusal leaves the page and his words alone (React empties a form after its `action`, so this sends it itself). */
export function useKeptForm() {
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const send = (action: KeptAction) => (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    start(async () => setError(await refusalOf(action, fd)));
  };
  return { error, busy, send };
}
